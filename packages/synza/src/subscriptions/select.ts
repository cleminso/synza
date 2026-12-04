import { DateTime, Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import type { BillingReads } from "#billing/views.ts";
import { notifySubscriptionChange, type SubscriptionCallbacks } from "#customers/notify.ts";
import { publicBillingError } from "#errors/public.ts";
import { SynzaError } from "#errors/synzaError.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";

import { activateFreeAssignment } from "./assignments.ts";
import type {
  PurchaseCoreTables,
  PurchaseIntegration,
  PurchaseOperationFacts,
  PurchaseSelection,
} from "./integration.ts";
import { preparePurchase, resolveCapturedSelectionAt, resolvePurchaseAt } from "./occupancy.ts";
import { insertPurchase, purchaseStore, readPurchase, recordPurchaseOutcome } from "./purchases.ts";
import type { PurchaseInput, SubscribeResult } from "./selection.ts";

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

export function subscribe<E>(
  options: SubscriptionOperationOptions<E>,
  input: PurchaseInput,
): Effect.Effect<SubscribeResult, SynzaError> {
  return executeSubscription(options, input, publicBillingError);
}

// @lat: [[boundaries#Execution layers]]
// Public compatibility and canonical callers share selection and callback work.
// Only the execution boundary chooses the error projection.
export const executeSubscription = Effect.fnUntraced(function* <E>(
  options: SubscriptionOperationOptions<E>,
  input: PurchaseInput,
  projectFailure: (error: unknown) => SynzaError,
): Effect.fn.Return<SubscribeResult, SynzaError> {
  const on = { ...options.on };
  const outcome = yield* selectSubscription(options, input).pipe(Effect.mapError(projectFailure));
  // @lat: [[appEvents#Dispatch and failures]]
  // Notification is outside retry and acceptance. Failure never reopens work.
  if (outcome.changed) yield* notifySubscriptionChange({ ...options, on }, outcome.customerId);
  return outcome.result;
});

// @lat: [[storage#Purchase admission]]
// Admission, local activation, allowances, and local outcome share acceptance.
// Integration continuation runs only after that transaction confirms its identity.
export const selectSubscription = Effect.fnUntraced(function* <E>(
  options: SubscriptionOptions<E>,
  input: PurchaseInput,
) {
  const prepared = yield* preparePurchase(options, input);
  const { db, tables, integration } = options;
  const store = purchaseStore(tables, integration);
  const accepted = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const now = yield* DateTime.nowAsDate;
      const resolved = yield* resolvePurchaseAt(tx, tables, prepared, store, now);
      let selection: PurchaseSelection;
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
        const operation = yield* readPurchase(tx, tables, replay);
        if (operation.hasBoundSource) {
          yield* integration.assertExecutable(tx, operation);
          return {
            kind: "integration" as const,
            operationId: operation.id,
            invocation: resolved.invocation!,
          };
        }
        const versions = yield* tx.all(tables.synza_products);
        const target = versions.find((version) => version.id === operation.planVersionId);
        if (target?.amountMinor != null) {
          yield* integration.assertExecutable(tx, operation);
          return {
            kind: "integration" as const,
            operationId: operation.id,
            invocation: resolved.invocation!,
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
          store,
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
        // Unsupported paths must fail before an unresolved operation is written.
        yield* integration.assertExecutable(tx, selection);
        const operation = yield* insertPurchase(tx, tables, selection, {
          now,
          outcome: "unresolved",
          resultAssignmentId: null,
        });
        // Revalidate exact captured evidence through the bound integration.
        yield* integration.assertExecutable(tx, operation);
        return {
          kind: "integration" as const,
          operationId: operation.id,
          invocation: resolved.invocation!,
        };
      }

      const resultAssignmentId = selection.noOp
        ? selection.source?.id
        : yield* activateFreeAssignment(tx, tables, {
            customerRowId: selection.customer.id,
            planVersionId: selection.target.id,
            sourceAssignmentId: selection.source?.id ?? null,
            now,
          });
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
        });
      }
      return { kind: "local" as const, changed: !selection.noOp, status: "accepted" as const };
    }),
  );
  if (accepted.kind === "integration") {
    const outcome = yield* integration.continuePurchase(accepted.operationId, accepted.invocation);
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
