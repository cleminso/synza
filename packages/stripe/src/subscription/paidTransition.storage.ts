import { DateTime, Effect, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { billingOperationError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import type { StripeCustomerTables } from "#customer/customer.storage.ts";
import { isWithinStripeRetryWindow } from "#internal/stripeRequest.ts";

import {
  checkOperationCorrelation,
  prepareOperationScope,
  retireAcceptedAction,
  verifiedPaidRequestCorrelation,
} from "./purchase.storage.ts";
import {
  readPurchaseActionIdentity,
  readPurchaseSource,
  clearanceReached,
  type PurchaseOperation,
  type PurchaseTables,
} from "./purchase.storage.ts";
import { clearPurchaseAction } from "./purchase.storage.ts";
import { readPreparedSource, type PreparedSourceColumns } from "./subscriptionFacts.ts";

export type PaidTransitionStep = Exclude<
  NonNullable<PurchaseOperation["pendingActionKind"]>,
  "checkout"
>;
export type PaidTransitionAction =
  | { readonly kind: "createSchedule"; readonly sourceSubscriptionId: string }
  | {
      readonly kind:
        | "releaseSchedule"
        | "clearCancellation"
        | "configureCardCollection"
        | "cancelAtPeriodEnd";
      readonly targetResourceId: string;
    }
  | {
      readonly kind: "upgrade";
      readonly targetResourceId: string;
      readonly priceId: string;
      readonly prorationSecond: number;
    }
  | {
      readonly kind: "updateSchedule";
      readonly scheduleId: string;
      readonly priceId: string;
      readonly sourcePhase: () => unknown;
    };
type Parameters = typeof Schema.JsonObject.Type;
export type PurchaseRequest = {
  readonly requestId: string;
  readonly step: PaidTransitionStep | undefined;
  readonly accountId: string;
  readonly livemode: boolean;
  readonly firstAttemptAt: Date;
  readonly senderRevision: string | null;
  readonly targetResourceId: string | undefined;
  readonly observedResourceId: string | undefined;
  readonly parameters: Parameters;
};
const sameParameters = Schema.toEquivalence(Schema.JsonObject);
export const samePurchaseRequest = (left: PurchaseRequest, right: PurchaseRequest) =>
  left.requestId === right.requestId &&
  left.step === right.step &&
  left.accountId === right.accountId &&
  left.livemode === right.livemode &&
  left.firstAttemptAt.getTime() === right.firstAttemptAt.getTime() &&
  left.targetResourceId === right.targetResourceId &&
  sameParameters(left.parameters, right.parameters);
export const readPurchaseRequest = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<
    PurchaseTables,
    "synza_products" | "synza_stripe_product" | "synza_stripe_subscription" | "synza_subscriptions"
  > &
    Partial<Pick<StripeCustomerTables, "synza_stripe_customer">>,
  operation: PurchaseOperation,
  stripeCustomerId?: string,
) {
  const identity = yield* readPurchaseActionIdentity(operation);
  if (!identity) return undefined;
  const kind = operation.pendingActionKind!;
  const metadata = {
    synza_operation_id: operation.id,
    synza_plan_version_id: operation.planVersionId,
    synza_request_id: identity.requestId,
    ...(kind === "checkout" ? {} : { synza_transition_step: kind }),
  };
  let priceId: string | undefined;
  let productId: string | undefined;
  let version: PurchaseTables["synza_products"]["_rowType"] | undefined;
  if (kind === "checkout" || kind === "upgrade" || kind === "updateSchedule") {
    const versions = yield* tx.all(tables.synza_products.where({ id: operation.planVersionId }));
    const mappings = yield* tx.all(
      tables.synza_stripe_product.where({ planVersionId: operation.planVersionId }),
    );
    version = versions[0];
    const mapping = mappings[0];
    if (
      versions.length !== 1 ||
      !version ||
      mappings.length !== 1 ||
      !mapping?.mappingVerifiedAt ||
      !mapping.stripePriceId ||
      !mapping.stripeProductId ||
      mapping.publicationScope !== `${identity.accountId}:${identity.livemode}`
    )
      return yield* Effect.fail(paidTransitionError("The exact version mapping is unavailable."));
    priceId = mapping.stripePriceId;
    productId = mapping.stripeProductId;
  }
  let parameters: Parameters;
  const source = operation.sourceSubscriptionId;
  if (kind === "checkout") {
    if (!stripeCustomerId && tables.synza_stripe_customer) {
      const associations = yield* tx.all(
        tables.synza_stripe_customer.where({ customerId: operation.customerId }),
      );
      if (associations.length !== 1)
        return yield* Effect.fail(paidTransitionError("Checkout Customer is ambiguous."));
      stripeCustomerId = associations[0]?.stripeCustomerId ?? undefined;
    }
    if (
      !stripeCustomerId ||
      !operation.pendingSuccessUrl ||
      !operation.pendingCancelUrl ||
      !version?.currency
    )
      return yield* Effect.fail(paidTransitionError("Checkout inputs are incomplete."));
    const checkoutMetadata = { ...metadata, synza_product_id: productId! };
    parameters = {
      mode: "subscription",
      customer: stripeCustomerId,
      currency: version.currency,
      allowed_payment_method_types: ["card"],
      adaptive_pricing: { enabled: false },
      allow_promotion_codes: false,
      client_reference_id: operation.id,
      line_items: [{ price: priceId!, quantity: 1 }],
      success_url: operation.pendingSuccessUrl,
      cancel_url: operation.pendingCancelUrl,
      metadata: checkoutMetadata,
      subscription_data: { metadata: checkoutMetadata },
    };
  } else {
    if (!source) return yield* Effect.fail(paidTransitionError("The paid source is missing."));
    if (kind === "releaseSchedule") {
      if (!operation.pendingTargetId)
        return yield* Effect.fail(paidTransitionError("The release target is missing."));
      parameters = { preserve_cancel_date: true };
    } else if (kind === "createSchedule") {
      parameters = { from_subscription: source };
    } else if (kind === "updateSchedule") {
      if (
        !operation.originalScheduleId ||
        !operation.preparedSourcePeriodEndsAt ||
        !version?.billingInterval
      )
        return yield* Effect.fail(paidTransitionError("The scheduled target is incomplete."));
      const current = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(
        operation.pendingSourcePhase,
      ).pipe(Effect.mapError(() => paidTransitionError("The frozen source phase is invalid.")));
      const boundary = operation.preparedSourcePeriodEndsAt.getTime() / 1000;
      parameters = {
        end_behavior: "release",
        proration_behavior: "none",
        metadata,
        phases: [
          current,
          {
            start_date: boundary,
            duration: { interval: version.billingInterval, interval_count: 1 },
            items: [{ price: priceId!, quantity: 1 }],
            metadata,
            proration_behavior: "none",
            billing_cycle_anchor: "phase_start",
            collection_method: "charge_automatically",
          },
        ],
      };
    } else {
      if (kind === "upgrade") {
        const { applied } = yield* readPurchaseSource(tx, tables, operation);
        if (operation.pendingProrationSecond === null)
          return yield* Effect.fail(paidTransitionError("The original proration date is missing."));
        parameters = {
          payment_behavior: "pending_if_incomplete",
          proration_behavior: "always_invoice",
          billing_cycle_anchor: { type: "unchanged" },
          proration_date: operation.pendingProrationSecond,
          items: [{ id: applied.subscriptionItemId, price: priceId!, quantity: 1 }],
          metadata,
        };
      } else if (kind === "configureCardCollection") {
        parameters = { payment_settings: { payment_method_types: ["card"] }, metadata };
      } else parameters = { cancel_at_period_end: kind === "cancelAtPeriodEnd", metadata };
    }
  }
  return { ...identity, parameters } satisfies PurchaseRequest;
});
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
    expectedSenderRevision?: string,
  ) => Effect.Effect<void, SynzaError>;
  readonly advanceClearance: (
    phase: NonNullable<PurchaseOperation["clearancePhase"]>,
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
          yield* readPurchaseSource(tx, options.tables, operation);
          yield* Effect.try({
            try: () => {
              if (operation.requestedTransition !== "resume") readPreparedSource(operation, true);
            },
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
          let pendingProrationSecond: number | null = null;
          let pendingSourcePhase: PurchaseOperation["pendingSourcePhase"] = null;
          if (action.kind === "upgrade") {
            const upgrade = yield* Schema.decodeUnknownEffect(
              Schema.Struct({ priceId: Schema.String, prorationSecond: Schema.Int }),
            )(action).pipe(
              Effect.mapError(() => paidTransitionError("Upgrade inputs are invalid.")),
            );
            pendingProrationSecond = upgrade.prorationSecond;
          }
          if (action.kind === "updateSchedule") {
            if (
              !targetResourceId ||
              (operation.originalScheduleId !== null &&
                operation.originalScheduleId !== targetResourceId)
            )
              return yield* Effect.fail(paidTransitionError("The original schedule differs."));
            pendingSourcePhase = yield* Effect.try({
              try: action.sourcePhase,
              catch: () => paidTransitionError("The schedule source phase cannot be captured."),
            }).pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.MutableJson)),
              ),
              Effect.mapError(() => paidTransitionError("The schedule source phase is invalid.")),
            );
          }
          const fields = {
            ...clearPurchaseAction,
            ...scope,
            pendingRequestId: requestId,
            pendingFirstAttemptAt: now,
            pendingSenderRevision: null,
            pendingActionKind: step,
            pendingTargetId: step === "releaseSchedule" ? (targetResourceId ?? null) : null,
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
          if (
            (action.kind === "upgrade" || action.kind === "updateSchedule") &&
            (action.kind === "upgrade"
              ? (request.parameters.items as Array<{ price: string }>)[0]?.price
              : (request.parameters.phases as Array<{ items: Array<{ price: string }> }>)[1]
                  ?.items[0]?.price) !== action.priceId
          )
            return yield* Effect.fail(
              paidTransitionError("The target mapping changed before sending."),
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
            request.observedResourceId !== undefined ||
            !request.senderRevision ||
            request.senderRevision !== original.senderRevision ||
            !isWithinStripeRetryWindow(request.firstAttemptAt, now.getTime())
          )
            return undefined;
          yield* tx.update(options.tables.synza_stripe_subscription, options.operationId, {
            pendingSenderRevision: null,
            updatedAt: now,
          });
          return { ...request, senderRevision: null };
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
          if (request.senderRevision !== null) return;
          const revision = crypto.randomUUID();
          const stopped = { ...operation, pendingSenderRevision: revision };
          const prerequisite =
            request.observedResourceId !== undefined &&
            request.step !== "upgrade" &&
            request.step !== undefined;
          yield* tx.update(options.tables.synza_stripe_subscription, operation.id, {
            pendingSenderRevision: revision,
            ...(prerequisite ? clearPurchaseAction : {}),
            ...retireAcceptedAction(stopped),
            updatedAt: now,
          });
        }),
      ),
    confirm: (original, observedResourceId, clearance, expectedSenderRevision) =>
      transaction((tx) =>
        Effect.gen(function* () {
          const { operation, request } = yield* read(tx);
          if (
            !request ||
            !samePurchaseRequest(request, original) ||
            (expectedSenderRevision !== undefined &&
              request.senderRevision !== expectedSenderRevision)
          )
            return yield* Effect.fail(
              paidTransitionError("The original paid action cannot accept this result."),
            );
          const correlation = yield* Effect.try({
            try: () => verifiedPaidRequestCorrelation(operation, request, observedResourceId),
            catch: () => paidTransitionError("The original paid result conflicts."),
          });
          if (clearance) yield* options.acceptClearance(tx, operation, clearance);
          // Forward progress survives wire retirement. Reentry verifies that
          // clearance instead of applying the old action to later future work.
          const retire =
            !!request.senderRevision && request.step !== "upgrade" && request.step !== undefined;
          const phase =
            request.step === "releaseSchedule"
              ? ("scheduleReleased" as const)
              : request.step === "clearCancellation"
                ? ("cancellationCleared" as const)
                : request.step === "configureCardCollection"
                  ? ("cardCollectionConfigured" as const)
                  : undefined;
          if (phase && !request.senderRevision)
            return yield* Effect.fail(paidTransitionError("Clearance sender is still active."));
          yield* tx.update(options.tables.synza_stripe_subscription, operation.id, {
            ...correlation,
            ...(retire ? clearPurchaseAction : {}),
            ...(phase && !clearanceReached(operation, phase) ? { clearancePhase: phase } : {}),
            updatedAt: yield* DateTime.nowAsDate,
          });
        }),
      ),
    advanceClearance: (phase) =>
      transaction((tx) =>
        Effect.gen(function* () {
          const { operation, request } = yield* read(tx);
          if (clearanceReached(operation, phase)) return;
          if (request)
            return yield* Effect.fail(
              paidTransitionError("An active action blocks clearance progress."),
            );
          yield* tx.update(options.tables.synza_stripe_subscription, operation.id, {
            clearancePhase: phase,
            updatedAt: yield* DateTime.nowAsDate,
          });
        }),
      ),
  };
}
