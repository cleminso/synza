import { DateTime, Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import type { BillingReads } from "#billing/billingRead.model.ts";
import { billingOperationError } from "#error/billingOperationError.ts";
import { SynzaError } from "#error/synzaError.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";

import { activateFreeAssignment } from "./assignment.storage.ts";
import { notifySubscriptionChange, type SubscriptionCallbacks } from "./callbacks.service.ts";
import type { PurchaseInput, SubscribeResult } from "./purchase.model.ts";
import {
  insertPurchase,
  purchaseStore,
  readPurchase,
  recordPurchaseOutcome,
} from "./purchase.storage.ts";
import {
  preparePurchase,
  resolveCapturedSelection,
  resolvePurchase,
} from "./purchaseAdmission.service.ts";
import type {
  PurchaseCoreTables,
  PurchaseIntegration,
  PurchaseOperationFacts,
  PurchaseSelection,
} from "./purchaseIntegration.model.ts";

type SubscriptionOptions<E> = {
  readonly db: JazzDb;
  readonly tables: PurchaseCoreTables;
  readonly returnUrlBase?: string | undefined;
  readonly approvedReturnOrigins: readonly string[];
  readonly integration: PurchaseIntegration<E>;
};

// @lat: [[boundaries#Execution layers]]
// Direct and configured calls share selection, error encoding, and callback decisions.
export const subscribe = Effect.fnUntraced(function* <E>(
  options: SubscriptionOptions<E> & {
    readonly on?: SubscriptionCallbacks | undefined;
    readonly reads: Pick<BillingReads, "subscriptions">;
  },
  input: PurchaseInput,
): Effect.fn.Return<SubscribeResult, SynzaError> {
  const on = { ...options.on };
  const outcome = yield* selectSubscription(options, input).pipe(
    Effect.mapError(billingOperationError),
  );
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
      const resolved = yield* resolvePurchase(tx, tables, prepared, store);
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
        selection = yield* resolveCapturedSelection(
          tx,
          tables,
          resolved.customer,
          operation,
          store,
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
          now: yield* DateTime.nowAsDate,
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

      const now = yield* DateTime.nowAsDate;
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
