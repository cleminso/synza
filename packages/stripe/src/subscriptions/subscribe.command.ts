import { DateTime, Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import {
  activateFreeAssignment,
  billingTransaction,
  SynzaError,
  type PurchaseInput,
  type SubscribeResult,
} from "synza/effect";
import {
  preparePurchase,
  recordPurchase,
  resolveCapturedSelection,
  resolvePurchase,
} from "./admitPurchase.command.ts";
import { publicPurchaseError } from "./purchase.storage.ts";
import { continueCheckoutPurchase } from "./checkoutPurchase.ts";
import type { CheckoutOptions } from "./checkoutPurchase.storage.ts";
import { notifySubscriptionChange } from "./subscriptionCallbacks.ts";
import {
  continuePaidPurchase,
  paidPurchaseKind,
  readPaidPurchase,
  type PaidPurchaseTables,
} from "./continuePaidPurchase.ts";

export type SubscribeTables = PaidPurchaseTables;

type Payload = { readonly customerId: string };
export type SubscriptionCallbacks = {
  readonly "customer.updated"?:
    | ((context: { readonly payload: Payload }) => void | Promise<void>)
    | undefined;
  readonly "*"?:
    | ((context: {
        readonly event: { readonly name: "customer.updated"; readonly payload: Payload };
      }) => void | Promise<void>)
    | undefined;
};

const unavailable = () =>
  new SynzaError({
    code: "SERVICE_UNAVAILABLE",
    message: "This subscription change requires provider execution.",
  });

/** Trusted direct entry point. The host authorizes each call for this existing Customer. */
export const subscribe = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: SubscribeTables;
    readonly returnUrlBase?: string | undefined;
    readonly approvedReturnOrigins: readonly string[];
    readonly on?: SubscriptionCallbacks | undefined;
    readonly apiKey?: string | undefined;
    readonly stripeConfig?: CheckoutOptions["stripeConfig"] | undefined;
  },
  input: PurchaseInput,
): Effect.fn.Return<SubscribeResult, SynzaError> {
  const prepared = yield* preparePurchase(options, input).pipe(
    Effect.mapError(publicPurchaseError),
  );
  const on = { ...options.on };
  const { db, tables } = options;
  const accepted = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const resolved = yield* resolvePurchase(tx, tables, prepared);
      let selection;
      let retained;
      if (resolved.kind === "retained") {
        const operation = resolved.operation;
        if (operation.outcome === "accepted" || operation.outcome === "scheduled") {
          return { kind: "local" as const, changed: false, status: operation.outcome };
        }
        if (operation.outcome !== "unresolved")
          return yield* Effect.fail(
            new SynzaError({
              code: "CONFLICT",
              message: "The original purchase is closed.",
            }),
          );
        if (operation.sourceSubscriptionId !== null) {
          if (!options.apiKey) return yield* Effect.fail(unavailable());
          const paid = yield* readPaidPurchase(tx, tables, operation.id);
          // Recovery is not accepted for public execution. Keep original evidence
          // untouched; accepted outcomes above still replay without provider work.
          if (paid.kind === "crossCurrencyCancellation")
            return yield* Effect.fail(unavailable());
          return { kind: "paid" as const, operationId: operation.id };
        }
        const versions = yield* tx.all(tables.synza_products);
        const target = versions.find((version) => version.id === operation.planVersionId);
        if (target?.amountMinor != null) {
          if (!options.apiKey) return yield* Effect.fail(unavailable());
          return { kind: "checkout" as const, operationId: operation.id };
        }
        // A local continuation may reuse its original admission. Remote work,
        // resume, and financial outcomes need the provider executor, not this path.
        if (
          operation.requestedTransition !== "selectPlan" ||
          operation.subscriptionId !== null ||
          operation.sourceSubscriptionId !== null ||
          operation.checkoutSessionId !== null ||
          operation.subscriptionScheduleId !== null ||
          (operation.retainedRequests !== null &&
            (!Array.isArray(operation.retainedRequests) || operation.retainedRequests.length !== 0))
        )
          return yield* Effect.fail(unavailable());
        selection = yield* resolveCapturedSelection(
          tx,
          tables,
          resolved.customer,
          operation,
          resolved.capturedIntent,
        );
        retained = operation;
      } else {
        selection = resolved;
      }
      // @lat: [[subscriptions#Plan selection]]
      // Reject unsupported new work before any write. A proven no-op can keep a
      // paid assignment; no provider confirmation or payment state is changed.
      if (
        !selection.noOp &&
        (selection.samePlan ||
          selection.target.amountMinor !== null ||
          (selection.sourceVersion !== undefined && selection.sourceVersion.amountMinor !== null))
      ) {
        if (selection.sourceVersion?.amountMinor != null) {
          const kind = paidPurchaseKind(selection.sourceVersion, selection.target, selection.samePlan);
          if (
            !options.apiKey ||
            !kind ||
            kind === "crossCurrencyCancellation"
          ) {
            return yield* Effect.fail(unavailable());
          }
          const operation = yield* recordPurchase(tx, tables, selection, {
            now: yield* DateTime.nowAsDate,
            outcome: "unresolved",
            resultAssignmentId: null,
          });
          yield* readPaidPurchase(tx, tables, operation.id);
          return { kind: "paid" as const, operationId: operation.id };
        }
        if (
          selection.samePlan ||
          selection.target.amountMinor === null ||
          selection.sourceVersion?.amountMinor != null ||
          !options.apiKey
        )
          return yield* Effect.fail(unavailable());
        const operation = yield* recordPurchase(tx, tables, selection, {
          now: yield* DateTime.nowAsDate,
          outcome: "unresolved",
          resultAssignmentId: null,
        });
        return { kind: "checkout" as const, operationId: operation.id };
      }
      const now = yield* DateTime.nowAsDate;
      const resultAssignmentId = selection.noOp
        ? selection.source?.id
        : yield* activateFreeAssignment(tx, tables, {
            customerRowId: selection.customer.id,
            planVersionId: selection.target.id,
            sourceAssignmentId: selection.source?.id ?? null,
            now,
          });
      if (!resultAssignmentId) return yield* Effect.fail(unavailable());
      // @lat: [[storage#Purchase admission]]
      // There is no committed unresolved slot between admission and local
      // activation. Any accounting or outcome failure rejects this entire decision.
      if (retained) {
        yield* tx.update(tables.synza_stripe_subscription, retained.id, {
          outcome: "accepted",
          resultAssignmentId,
          outcomeRecordedAt: now,
          updatedAt: now,
        });
      } else {
        yield* recordPurchase(tx, tables, selection, {
          now,
          outcome: "accepted",
          resultAssignmentId,
        });
      }
      return { kind: "local" as const, changed: !selection.noOp, status: "accepted" as const };
    }),
  ).pipe(Effect.mapError(publicPurchaseError));
  const outcome =
    accepted.kind === "paid"
      ? yield* continuePaidPurchase(
          {
            db,
            tables,
            apiKey: options.apiKey!,
            stripeConfig: options.stripeConfig,
          },
          accepted.operationId,
        )
      : accepted.kind === "checkout"
        ? yield* continueCheckoutPurchase(
            {
              db,
              tables,
              apiKey: options.apiKey!,
              stripeConfig: options.stripeConfig,
            },
            accepted.operationId,
          )
        : {
            changed: accepted.changed,
            result: {
              status: accepted.status,
              paymentUrl: null,
              requiredAction: null,
            } satisfies SubscribeResult,
          };
  // @lat: [[appEvents#Dispatch and failures]]
  // Notification is not part of retry or acceptance. Failure never reopens work.
  if (outcome.changed) {
    yield* notifySubscriptionChange(on, prepared.request.customerId);
  }
  return outcome.result;
});
