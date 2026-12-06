import { DateTime, Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import type { BillingReads } from "#billing/read.ts";
import { notifySubscriptionChange, type SubscriptionCallbacks } from "#customers/notify.ts";
import { publicBillingError } from "#errors/public.ts";
import { SynzaError } from "#errors/synzaError.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";

import { stageAssignmentActivation, type AssignmentSelection } from "./assignments.ts";
import { preparePurchase, resolveCapturedSelectionAt, resolvePurchaseAt } from "./occupancy.ts";
import type { PurchaseCoreTables, PurchaseOperationFacts } from "./purchases.ts";
import { insertPurchase, recordPurchaseOutcome } from "./purchases.ts";
import {
  selectPaidPurchaseTransition,
  type PurchaseIntegration,
  type PurchaseSelection,
  type PurchaseInput,
  type SubscribeResult,
} from "./selection.ts";

type SubscriptionOptions<E> = {
  readonly db: JazzDb;
  readonly tables: PurchaseCoreTables;
  readonly returnUrlBase?: string | undefined;
  readonly approvedReturnOrigins: readonly string[];
  readonly integration: PurchaseIntegration<E>;
};

type SubscriptionOperationOptions<E> = SubscriptionOptions<E> & {
  readonly on?: SubscriptionCallbacks | undefined;
  readonly reads: Pick<BillingReads, "subscriptions">;
};

// @lat: [[boundaries#Execution layers]]
// Supported host boundaries share one operation and deliberate error projection.
export const subscribe = Effect.fnUntraced(function* <E>(
  options: SubscriptionOperationOptions<E>,
  input: PurchaseInput,
): Effect.fn.Return<SubscribeResult, SynzaError> {
  const prepared = yield* preparePurchase(options, input).pipe(Effect.mapError(publicBillingError));
  return yield* subscribePrepared(options, prepared);
});

// HTTP setup already snapshots this invocation before any Customer writes.
export const subscribePrepared = Effect.fnUntraced(function* <E>(
  options: SubscriptionOperationOptions<E>,
  prepared: Effect.Success<ReturnType<typeof preparePurchase>>,
): Effect.fn.Return<SubscribeResult, SynzaError> {
  const on = { ...options.on };
  const outcome = yield* selectPreparedSubscription(options, prepared).pipe(
    Effect.mapError(publicBillingError),
  );
  // @lat: [[appEvents#Dispatch and failures]]
  // Notification is outside retry and acceptance. Failure never reopens work.
  if (outcome.changed) yield* notifySubscriptionChange({ ...options, on }, outcome.customerId);
  return outcome.result;
});

// @lat: [[storage#Purchase admission]]
// Admission, local activation, allowances, and local outcome share acceptance.
// Integration continuation runs only after that transaction confirms its identity.
const selectPreparedSubscription = Effect.fnUntraced(function* <E>(
  options: SubscriptionOptions<E>,
  prepared: Effect.Success<ReturnType<typeof preparePurchase>>,
) {
  const { db, tables, integration } = options;
  const accepted = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const now = yield* DateTime.nowAsDate;
      const resolved = yield* resolvePurchaseAt(tx, tables, prepared, integration, now);
      let selection: PurchaseSelection & AssignmentSelection;
      let retained: PurchaseOperationFacts | undefined;
      if (resolved.kind === "retained") {
        const replay = resolved.operation;
        if (replay.outcome === "accepted" || replay.outcome === "scheduled") {
          return { kind: "local" as const, changed: false, status: replay.outcome };
        }
        if (replay.outcome !== "unresolved") {
          return yield* Effect.fail(
            new SynzaError({ code: "CONFLICT", message: "The original purchase is closed." }),
          );
        }
        const operation = replay;
        if (operation.hasBoundSource || operation.target.amountMinor !== null) {
          yield* integration.admitOperation(tx, operation);
          return {
            kind: "integration" as const,
            operationId: operation.id,
            invocation: resolved.invocation!,
            created: false,
          };
        }
        if (!operation.localOnly) {
          return yield* Effect.fail(
            new SynzaError({
              code: "SERVICE_UNAVAILABLE",
              message: "This subscription change requires provider execution.",
            }),
          );
        }
        selection = yield* resolveCapturedSelectionAt(
          tx,
          tables,
          resolved.customer,
          operation,
          integration,
          now,
        );
        retained = operation;
      } else {
        selection = resolved;
      }

      const requiresIntegration =
        !selection.noOp &&
        (selection.samePlan ||
          selection.target.amountMinor !== null ||
          selection.sourceVersion?.amountMinor != null);
      if (requiresIntegration) {
        const transition =
          selection.sourceVersion?.amountMinor != null
            ? selectPaidPurchaseTransition(
                selection.sourceVersion,
                selection.target,
                selection.samePlan,
              )
            : "startPaid";
        // Unsupported paths must fail before an unresolved operation is written.
        yield* integration.checkSupport(transition, resolved.invocation!);
        const operation = yield* insertPurchase(tx, tables, selection, {
          now,
          outcome: "unresolved",
          resultAssignmentId: null,
          replacementTiming:
            transition === "upgrade" ? "immediate" : transition === "schedule" ? "periodEnd" : null,
        });
        // Revalidate exact captured evidence through the bound integration.
        yield* integration.admitOperation(tx, operation);
        return {
          kind: "integration" as const,
          operationId: operation.id,
          invocation: resolved.invocation!,
          created: true,
        };
      }

      const resultAssignmentId = selection.noOp
        ? selection.source?.id
        : yield* stageAssignmentActivation(
            tx,
            tables,
            {
              selection,
              now,
              verifiedCoverage: null,
            },
            undefined,
          );
      if (!resultAssignmentId) {
        return yield* Effect.fail(
          new SynzaError({
            code: "SERVICE_UNAVAILABLE",
            message: "This subscription change requires provider execution.",
          }),
        );
      }
      if (retained) {
        yield* recordPurchaseOutcome(tx, tables, retained.id, {
          outcome: "accepted",
          resultAssignmentId,
        });
      } else {
        yield* insertPurchase(tx, tables, selection, {
          now,
          outcome: "accepted",
          resultAssignmentId,
          replacementTiming: null,
        });
      }
      return { kind: "local" as const, changed: !selection.noOp, status: "accepted" as const };
    }),
  );
  if (accepted.kind === "integration") {
    const outcome = yield* integration.continuePurchase(
      accepted.operationId,
      accepted.invocation,
      accepted.created,
    );
    return { ...outcome, customerId: prepared.request.customerId };
  }
  return {
    customerId: prepared.request.customerId,
    changed: accepted.changed,
    result: {
      status: accepted.status,
      paymentUrl: null,
      requiredAction: null,
    } satisfies SubscribeResult,
  };
});
