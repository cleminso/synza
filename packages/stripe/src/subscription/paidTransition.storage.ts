import { DateTime, Effect, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { billingOperationError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import { pendingActionChanges } from "#internal/pendingAction.ts";
import { isWithinStripeRetryWindow, stripeRequestOptions } from "#internal/stripeRequest.ts";

import {
  checkOperationCorrelation,
  prepareOperationScope,
  retireAcceptedAction,
  verifiedPaidRequestCorrelation,
} from "./acceptedRequestEvidence.ts";
import {
  readPurchaseRequest,
  type PurchaseOperation,
  type PurchaseTables,
} from "./purchase.storage.ts";
import {
  clearPurchaseAction,
  samePurchaseRequest,
  type PaidTransitionAction,
  type PurchaseRequest,
} from "./purchaseAction.model.ts";
import { readPreparedSource, type PreparedSourceColumns } from "./subscriptionFacts.ts";

export type { PaidTransitionStep } from "./purchaseAction.model.ts";
export type PaidTransitionClearance =
  | { readonly kind: "scheduleReleased"; readonly scheduleId: string }
  | { readonly kind: "cancellationCleared"; readonly subscriptionId: string };
export const transitionStepMetadataKey = "synza_transition_step";
export const transitionRequestMetadataKey = "synza_request_id";
export const transitionOperationMetadataKey = "synza_operation_id";
export const transitionVersionMetadataKey = "synza_plan_version_id";
export const paidTransitionError = (message: string) =>
  new SynzaError({ code: "OUTCOME_UNKNOWN", message });

export const UpgradeParametersSchema = Schema.Struct({
  payment_behavior: Schema.Literal("pending_if_incomplete"),
  proration_behavior: Schema.Literal("always_invoice"),
  billing_cycle_anchor: Schema.Struct({ type: Schema.Literal("unchanged") }),
  proration_date: Schema.Int,
  items: Schema.Tuple([
    Schema.Struct({ id: Schema.String, price: Schema.String, quantity: Schema.Literal(1) }),
  ]),
  metadata: Schema.Record(Schema.String, Schema.String),
});
/** Validate the rebuilt owner-specific transport parameters, not stored JSON. */
export const decodeUpgradeRequest = Effect.fnUntraced(function* (
  request: PurchaseRequest,
  operation: PreparedSourceColumns &
    Pick<PurchaseOperation, "id" | "planVersionId" | "sourceSubscriptionId">,
) {
  const context = yield* Effect.try({
    try: () => readPreparedSource(operation, true),
    catch: () => paidTransitionError("The original upgrade source is invalid."),
  });
  if (
    !context?.invoiceId ||
    request.step !== "upgrade" ||
    request.targetResourceId !== operation.sourceSubscriptionId
  )
    return yield* Effect.fail(paidTransitionError("The original upgrade source is incomplete."));
  const parameters = yield* Schema.decodeUnknownEffect(UpgradeParametersSchema)(
    request.parameters,
  ).pipe(Effect.mapError(() => paidTransitionError("Upgrade transport parameters are invalid.")));
  if (parameters.items[0].id !== context.itemId)
    return yield* Effect.fail(
      paidTransitionError("The upgrade transport belongs to another operation."),
    );
  return { context, parameters };
});

export type PaidTransitionStore = {
  readonly read: () => Effect.Effect<
    {
      readonly request: PurchaseRequest | undefined;
      readonly operation: PurchaseOperation;
      readonly originalScheduleId: string | null;
    },
    SynzaError
  >;
  readonly prepare: (
    action: PaidTransitionAction,
  ) => Effect.Effect<{ readonly request: PurchaseRequest; readonly send: boolean }, SynzaError>;
  readonly claimRetry: (
    request: PurchaseRequest,
  ) => Effect.Effect<PurchaseRequest | undefined, SynzaError>;
  readonly finish: (request: PurchaseRequest) => Effect.Effect<void, SynzaError>;
  readonly confirm: (
    request: PurchaseRequest,
    observedResourceId: string,
    clearance?: PaidTransitionClearance,
    expectedSenderFinishedAt?: Date,
  ) => Effect.Effect<void, SynzaError>;
};

export function makePaidTransitionStore(options: {
  readonly db: JazzDb;
  readonly tables: PurchaseTables;
  readonly operationId: string;
  readonly accountId: string;
  readonly livemode: boolean;
  readonly acceptClearance: (
    tx: JazzTransaction,
    operation: PurchaseOperation,
    clearance: PaidTransitionClearance,
  ) => Effect.Effect<void, SynzaError>;
}): PaidTransitionStore {
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(billingOperationError));
  const read = Effect.fnUntraced(function* (tx: JazzTransaction, allowStoppedCompletion = false) {
    const rows = yield* tx.all(
      options.tables.synza_stripe_subscription.where({ id: options.operationId }),
    );
    const operation = rows[0];
    if (
      rows.length !== 1 ||
      !operation ||
      (!allowStoppedCompletion && operation.outcome !== "unresolved")
    )
      return yield* Effect.fail(paidTransitionError("The original paid transition is not open."));
    const customers = yield* tx.all(
      options.tables.synza_customers.where({ id: operation.customerId }),
    );
    if (customers.length !== 1 || (!allowStoppedCompletion && customers[0]?.removalId !== null))
      return yield* Effect.fail(
        new SynzaError({ code: "CONFLICT", message: "Customer removal is in progress." }),
      );
    const request = yield* readPurchaseRequest(tx, options.tables, operation);
    yield* checkOperationCorrelation(operation, request);
    if (
      operation.accountId !== null &&
      (operation.accountId !== options.accountId || operation.livemode !== options.livemode)
    )
      return yield* Effect.fail(paidTransitionError("The original paid scope differs."));
    return { operation, request, originalScheduleId: operation.originalScheduleId };
  });
  return {
    read: () => transaction(read),
    prepare: (action) =>
      transaction((tx) =>
        Effect.gen(function* () {
          const { operation, request: original } = yield* read(tx);
          const step = action.kind;
          const targetResourceId =
            action.kind === "createSchedule"
              ? undefined
              : action.kind === "updateSchedule"
                ? action.scheduleId
                : action.targetResourceId;
          if (
            (action.kind === "createSchedule" &&
              action.sourceSubscriptionId !== operation.sourceSubscriptionId) ||
            (action.kind !== "createSchedule" &&
              action.kind !== "releaseSchedule" &&
              action.kind !== "updateSchedule" &&
              targetResourceId !== operation.sourceSubscriptionId)
          )
            return yield* Effect.fail(
              paidTransitionError("The action target differs from its native owner."),
            );
          if (original) {
            if (original.step !== step || original.targetResourceId !== targetResourceId)
              return yield* Effect.fail(
                paidTransitionError("An earlier provider action requires reconciliation."),
              );
            return { request: original, send: false };
          }
          const scope = yield* Effect.try({
            try: () => prepareOperationScope(operation, options),
            catch: () => paidTransitionError("The original paid scope differs."),
          });
          yield* Effect.try({
            try: () => readPreparedSource(operation, true),
            catch: () => paidTransitionError("Provider work requires a prepared source."),
          });
          if (
            (step === "upgrade" && operation.upgradeRequestId) ||
            (step === "createSchedule" && operation.originalScheduleId) ||
            (step === "updateSchedule" && operation.scheduleUpdateRequestId) ||
            (step === "cancelAtPeriodEnd" && operation.sourceCancellationRequestId)
          )
            return yield* Effect.fail(
              paidTransitionError("The action has already reached its native checkpoint."),
            );
          const now = yield* DateTime.nowAsDate;
          const requestId = crypto.randomUUID();
          let pendingPriceId: string | null = null;
          let pendingProrationSecond: number | null = null;
          let pendingSourcePhase: unknown = null;
          if (action.kind === "upgrade") {
            const upgrade = yield* Schema.decodeUnknownEffect(
              Schema.Struct({ priceId: Schema.String, prorationSecond: Schema.Int }),
            )(action).pipe(
              Effect.mapError(() => paidTransitionError("Upgrade inputs are invalid.")),
            );
            pendingPriceId = upgrade.priceId;
            pendingProrationSecond = upgrade.prorationSecond;
          }
          if (action.kind === "updateSchedule") {
            if (
              !targetResourceId ||
              (operation.originalScheduleId !== null &&
                operation.originalScheduleId !== targetResourceId)
            )
              return yield* Effect.fail(paidTransitionError("The original schedule differs."));
            pendingPriceId = yield* Schema.decodeUnknownEffect(Schema.String)(action.priceId).pipe(
              Effect.mapError(() => paidTransitionError("Schedule target inputs are invalid.")),
            );
            pendingSourcePhase = yield* Effect.try({
              try: action.sourcePhase,
              catch: () => paidTransitionError("The schedule source phase cannot be captured."),
            }).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
              Effect.mapError(() => paidTransitionError("The schedule source phase is invalid.")),
            );
          }
          const fields = {
            ...clearPurchaseAction,
            ...scope,
            ...pendingActionChanges({
              requestId,
              outcome: "unresolved",
              apiVersion: stripeRequestOptions.apiVersion,
              recipeVersion: 1,
              firstAttemptAt: now,
              senderFinishedAt: null,
            }),
            pendingActionKind: step,
            pendingTargetId: step === "releaseSchedule" ? (targetResourceId ?? null) : null,
            pendingPriceId,
            pendingProrationSecond,
            pendingSourcePhase,
            ...(step === "updateSchedule" ? { originalScheduleId: targetResourceId! } : {}),
            updatedAt: now,
          };
          const request = yield* readPurchaseRequest(tx, options.tables, {
            ...operation,
            ...fields,
          });
          if (!request || request.targetResourceId !== targetResourceId)
            return yield* Effect.fail(
              paidTransitionError("The action target differs from its native owner."),
            );
          yield* tx.update(options.tables.synza_stripe_subscription, operation.id, fields);
          return { request, send: true };
        }),
      ),
    claimRetry: (original) =>
      transaction((tx) =>
        Effect.gen(function* () {
          const { request } = yield* read(tx);
          const now = yield* DateTime.nowAsDate;
          if (
            !request ||
            !samePurchaseRequest(request, original) ||
            request.outcome !== "unresolved" ||
            !request.senderFinishedAt ||
            !isWithinStripeRetryWindow(request.firstAttemptAt, now.getTime())
          )
            return undefined;
          yield* tx.update(options.tables.synza_stripe_subscription, options.operationId, {
            pendingSenderFinishedAt: null,
            updatedAt: now,
          });
          return { ...request, senderFinishedAt: undefined };
        }),
      ),
    finish: (original) =>
      transaction((tx) =>
        Effect.gen(function* () {
          const { operation, request } = yield* read(tx, true);
          const metadata = original.parameters.metadata;
          if (
            original.accountId !== options.accountId ||
            original.livemode !== options.livemode ||
            (original.step !== "createSchedule" &&
              original.step !== "releaseSchedule" &&
              (typeof metadata !== "object" ||
                metadata === null ||
                Array.isArray(metadata) ||
                !("synza_operation_id" in metadata) ||
                metadata.synza_operation_id !== operation.id ||
                !("synza_plan_version_id" in metadata) ||
                metadata.synza_plan_version_id !== operation.planVersionId))
          )
            return yield* Effect.fail(
              paidTransitionError("The sender belongs to another operation."),
            );
          // A delayed finish never clears or recreates a successor action.
          if (!request) {
            if (operation.outcome === "unresolved")
              return yield* Effect.fail(
                paidTransitionError("The original paid sender action is missing."),
              );
            return;
          }
          if (request.requestId !== original.requestId) return;
          if (!samePurchaseRequest(request, original))
            return yield* Effect.fail(paidTransitionError("The original paid action changed."));
          const now = yield* DateTime.nowAsDate;
          const stopped = { ...operation, pendingSenderFinishedAt: now };
          const prerequisite =
            request.outcome === "verifiedResult" &&
            request.step !== "upgrade" &&
            request.step !== undefined;
          yield* tx.update(options.tables.synza_stripe_subscription, operation.id, {
            pendingSenderFinishedAt: now,
            ...(prerequisite ? clearPurchaseAction : retireAcceptedAction(stopped)),
            updatedAt: now,
          });
        }),
      ),
    confirm: (original, observedResourceId, clearance, expectedSenderFinishedAt) =>
      transaction((tx) =>
        Effect.gen(function* () {
          const { operation, request } = yield* read(tx);
          if (
            !request ||
            !samePurchaseRequest(request, original) ||
            request.outcome === "confirmedFailure" ||
            (expectedSenderFinishedAt !== undefined &&
              request.senderFinishedAt?.getTime() !== expectedSenderFinishedAt.getTime())
          )
            return yield* Effect.fail(
              paidTransitionError("The original paid action cannot accept this result."),
            );
          const correlation = yield* Effect.try({
            try: () => verifiedPaidRequestCorrelation(operation, request, observedResourceId),
            catch: () => paidTransitionError("The original paid result conflicts."),
          });
          if (clearance) yield* options.acceptClearance(tx, operation, clearance);
          const retire =
            !!request.senderFinishedAt && request.step !== "upgrade" && request.step !== undefined;
          yield* tx.update(options.tables.synza_stripe_subscription, operation.id, {
            ...correlation,
            ...(retire ? clearPurchaseAction : { pendingOutcome: "verifiedResult" as const }),
            updatedAt: yield* DateTime.nowAsDate,
          });
        }),
      ),
  };
}
