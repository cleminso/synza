import { DateTime, Effect, Exit, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { billingOperationError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import { isWithinStripeRetryWindow } from "#internal/stripeRequest.ts";

import {
  checkOperationCorrelation,
  assertOperationScope,
  retireAcceptedAction,
  verifiedPaidRequestCorrelation,
  purchaseActionRequestId,
} from "./purchase.storage.ts";
import {
  readPurchaseActionIdentity,
  readPurchaseSource,
  clearanceReached,
  type PaidClearancePhase,
  type PurchaseOperation,
  type PurchaseTables,
} from "./purchase.storage.ts";
import { clearPurchaseAction } from "./purchase.storage.ts";
import { readPurchaseOperations } from "./purchaseReader.storage.ts";
import { readPreparedSource, type PreparedSourceColumns } from "./subscriptionFacts.ts";

export type PaidTransitionStep = Exclude<PurchaseOperation["pendingKind"], "checkout" | null>;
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
const sourceMetadata = Schema.Record(Schema.String, Schema.String);
const sourceDiscount = Schema.Union([
  Schema.Struct({ discount: Schema.NonEmptyString }),
  Schema.Struct({ promotion_code: Schema.NonEmptyString }),
  Schema.Struct({ coupon: Schema.NonEmptyString }),
]);
// Validate without replacing or stripping the frozen retry inputs.
const storedSourcePhase = Schema.decodeUnknownExit(
  Schema.Struct({
    start_date: Schema.Int,
    end_date: Schema.Int,
    items: Schema.Tuple([
      Schema.Struct({
        price: Schema.NonEmptyString,
        quantity: Schema.Literal(1),
        metadata: Schema.optionalKey(sourceMetadata),
        tax_rates: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
        discounts: Schema.optionalKey(Schema.Array(sourceDiscount)),
      }),
    ]),
    metadata: sourceMetadata,
    proration_behavior: Schema.Literal("none"),
    currency: Schema.optionalKey(Schema.NonEmptyString),
    collection_method: Schema.optionalKey(
      Schema.Literals(["charge_automatically", "send_invoice"]),
    ),
    default_payment_method: Schema.optionalKey(Schema.NonEmptyString),
    default_tax_rates: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    description: Schema.optionalKey(Schema.String),
    discounts: Schema.optionalKey(Schema.Array(sourceDiscount)),
    billing_cycle_anchor: Schema.optionalKey(Schema.Literals(["automatic", "phase_start"])),
    automatic_tax: Schema.optionalKey(
      Schema.Struct({
        enabled: Schema.Boolean,
        liability: Schema.optionalKey(
          Schema.Struct({
            type: Schema.Literals(["account", "self"]),
            account: Schema.optionalKey(Schema.NonEmptyString),
          }),
        ),
      }),
    ),
  }),
);
export const samePurchaseRequest = (left: PurchaseRequest, right: PurchaseRequest) =>
  left.requestId === right.requestId &&
  left.step === right.step &&
  left.accountId === right.accountId &&
  left.livemode === right.livemode &&
  left.firstAttemptAt.getTime() === right.firstAttemptAt.getTime() &&
  left.targetResourceId === right.targetResourceId &&
  sameParameters(left.parameters, right.parameters);
export function buildCheckoutParameters(input: {
  readonly operationId: string;
  readonly planVersionId: string;
  readonly requestId: string;
  readonly stripeCustomerId: string;
  readonly currency: string;
  readonly priceId: string;
  readonly productId: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
}) {
  const metadata = {
    synza_operation_id: input.operationId,
    synza_plan_version_id: input.planVersionId,
    synza_request_id: input.requestId,
    synza_product_id: input.productId,
  };
  return {
    mode: "subscription",
    customer: input.stripeCustomerId,
    currency: input.currency,
    allowed_payment_method_types: ["card"],
    adaptive_pricing: { enabled: false },
    allow_promotion_codes: false,
    client_reference_id: input.operationId,
    line_items: [{ price: input.priceId, quantity: 1 }],
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    metadata,
    subscription_data: { metadata },
  } satisfies Stripe.Checkout.SessionCreateParams;
}
export const readPurchaseRequest = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  operation: PurchaseOperation,
  stripeCustomerId?: string,
) {
  const identity = yield* readPurchaseActionIdentity(operation);
  if (!identity) return undefined;
  const kind = operation.pendingKind!;
  const metadata = {
    synza_operation_id: operation.id,
    synza_plan_version_id: operation.planVersionId,
    synza_request_id: identity.requestId,
    ...(kind === "checkout" ? {} : { synza_transition_step: kind }),
  };
  let priceId: string | undefined;
  let productId: string | undefined;
  let version: PurchaseTables["synza_products"]["_rowType"] | undefined;
  if (
    kind === "checkout" ||
    kind === "createSubscription" ||
    kind === "upgrade" ||
    kind === "updateSchedule"
  ) {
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
  if (kind === "checkout" || kind === "createSubscription") {
    if (!stripeCustomerId && tables.synza_stripe_customer) {
      const associations = yield* tx.all(
        tables.synza_stripe_customer.where({ customerId: operation.customerId }),
      );
      if (associations.length !== 1)
        return yield* Effect.fail(paidTransitionError("Checkout Customer is ambiguous."));
      stripeCustomerId = associations[0]?.stripeCustomerId ?? undefined;
    }
    if (!stripeCustomerId || !version?.currency)
      return yield* Effect.fail(paidTransitionError("Checkout inputs are incomplete."));
    parameters =
      kind === "createSubscription"
        ? ({
            customer: stripeCustomerId,
            currency: version.currency,
            items: [{ price: priceId!, quantity: 1 }],
            collection_method: "charge_automatically",
            payment_behavior: "allow_incomplete",
            default_payment_method: operation.pendingTargetId!,
            metadata: { ...metadata, synza_product_id: productId! },
          } satisfies Stripe.SubscriptionCreateParams)
        : buildCheckoutParameters({
            operationId: operation.id,
            planVersionId: operation.planVersionId,
            requestId: identity.requestId,
            stripeCustomerId,
            currency: version.currency,
            priceId: priceId!,
            productId: productId!,
            successUrl: operation.pendingSuccessUrl!,
            cancelUrl: operation.pendingCancelUrl!,
          });
  } else {
    if (!source) return yield* Effect.fail(paidTransitionError("The paid source is missing."));
    if (kind === "releaseSchedule") {
      parameters = {
        preserve_cancel_date: true,
      } satisfies Stripe.SubscriptionScheduleReleaseParams;
    } else if (kind === "createSchedule") {
      parameters = { from_subscription: source } satisfies Stripe.SubscriptionScheduleCreateParams;
    } else if (kind === "updateSchedule") {
      if (
        !operation.originalScheduleId ||
        !operation.preparedSourcePeriodEndsAt ||
        !version?.billingInterval ||
        Exit.isFailure(
          storedSourcePhase(operation.pendingSourcePhase, { onExcessProperty: "error" }),
        )
      )
        return yield* Effect.fail(paidTransitionError("The scheduled target is incomplete."));
      const boundary = operation.preparedSourcePeriodEndsAt.getTime() / 1000;
      parameters = {
        end_behavior: "release",
        proration_behavior: "none",
        metadata,
        phases: [
          operation.pendingSourcePhase as Stripe.SubscriptionScheduleUpdateParams.Phase &
            Parameters,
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
      } satisfies Stripe.SubscriptionScheduleUpdateParams;
    } else {
      if (kind === "upgrade") {
        const { owner, applied } = yield* readPurchaseSource(tx, tables, operation);
        const sourceVersions = yield* tx.all(
          tables.synza_products.where({ id: owner.planVersionId }),
        );
        const sourceVersion = sourceVersions[0];
        if (
          sourceVersions.length !== 1 ||
          !sourceVersion?.billingInterval ||
          !version?.billingInterval
        )
          return yield* Effect.fail(
            paidTransitionError("The exact upgrade intervals are unavailable."),
          );
        parameters = {
          payment_behavior: "pending_if_incomplete",
          proration_behavior: "always_invoice",
          billing_cycle_anchor: {
            type: sourceVersion.billingInterval === version.billingInterval ? "unchanged" : "now",
          },
          proration_date: Math.floor(identity.firstAttemptAt.getTime() / 1000),
          items: [{ id: applied.subscriptionItemId, price: priceId!, quantity: 1 }],
          metadata,
        } satisfies Stripe.SubscriptionUpdateParams;
      } else if (kind === "configureCardCollection") {
        parameters = {
          payment_settings: { payment_method_types: ["card"] },
          metadata,
        } satisfies Stripe.SubscriptionUpdateParams;
      } else
        parameters = {
          cancel_at_period_end: kind === "cancelAtPeriodEnd",
          metadata,
        } satisfies Stripe.SubscriptionUpdateParams;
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

/** Verify independent source ownership; transport constants are rebuilt by Synza. */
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
  return { context, parameters: request.parameters as Stripe.SubscriptionUpdateParams };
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
  readonly advanceClearance: (phase: PaidClearancePhase) => Effect.Effect<void, SynzaError>;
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
    const rows = yield* readPurchaseOperations(tx, options.tables, { id: options.operationId });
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
            (action.kind !== "createSchedule" &&
              !Schema.is(Schema.NonEmptyString)(targetResourceId)) ||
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
          yield* Effect.try({
            try: () => assertOperationScope(operation, options),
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
            (step === "upgrade" && operation.upgradeInvoiceId) ||
            (step === "createSchedule" && operation.originalScheduleId) ||
            (step === "updateSchedule" && operation.scheduleUpdated) ||
            (step === "cancelAtPeriodEnd" && operation.sourceCancellationConfirmed) ||
            (step === "releaseSchedule" && clearanceReached(operation, "scheduleReleased")) ||
            (step === "clearCancellation" && clearanceReached(operation, "cancellationCleared")) ||
            (step === "configureCardCollection" &&
              clearanceReached(operation, "cardCollectionConfigured"))
          )
            return yield* Effect.fail(
              paidTransitionError("The action has already reached its native checkpoint."),
            );
          const now = yield* DateTime.nowAsDate;
          let pendingSourcePhase: PurchaseOperation["pendingSourcePhase"] = null;
          if (action.kind === "upgrade") {
            const period = yield* Effect.try({
              try: () => readPreparedSource(operation, true),
              catch: () => paidTransitionError("The original upgrade period is invalid."),
            });
            const second = Math.floor(now.getTime() / 1000);
            if (second < period.periodStartsAt || second >= period.boundary)
              return yield* Effect.fail(
                paidTransitionError("Upgrade admission is outside its prepared period."),
              );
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
            pendingFirstAttemptAt: now,
            pendingSenderRevision: null,
            pendingKind: action.kind,
            pendingTargetId: action.kind === "releaseSchedule" ? action.targetResourceId : null,
            pendingSourcePhase,
            ...(step === "updateSchedule" ? { originalScheduleId: targetResourceId! } : {}),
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
          yield* tx.update(options.tables.synza_stripe_subscription, operation.stripeId, fields);
          return { request, send: true };
        }),
      ),
    claimRetry: (original) =>
      transaction((tx) =>
        Effect.gen(function* () {
          const { operation, request } = yield* read(tx);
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
          yield* tx.update(options.tables.synza_stripe_subscription, operation.stripeId, {
            pendingSenderRevision: null,
          });
          return { ...request, senderRevision: null };
        }),
      ),
    finish: (original) =>
      transaction((tx) =>
        Effect.gen(function* () {
          const { operation, request } = yield* read(tx, true);
          if (
            original.accountId !== options.accountId ||
            original.livemode !== options.livemode ||
            original.requestId !== purchaseActionRequestId(operation, original.step ?? "checkout")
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
          if (request.senderRevision !== null) return;
          const revision = crypto.randomUUID();
          const stopped = { ...operation, pendingSenderRevision: revision };
          const prerequisite =
            request.observedResourceId !== undefined &&
            request.step !== "upgrade" &&
            request.step !== undefined;
          yield* tx.update(options.tables.synza_stripe_subscription, operation.stripeId, {
            pendingSenderRevision: revision,
            ...(prerequisite ? clearPurchaseAction : {}),
            ...retireAcceptedAction(stopped),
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
          yield* tx.update(options.tables.synza_stripe_subscription, operation.stripeId, {
            ...correlation,
            ...(retire ? clearPurchaseAction : {}),
            ...(phase && !clearanceReached(operation, phase) ? { clearancePhase: phase } : {}),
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
          yield* tx.update(options.tables.synza_stripe_subscription, operation.stripeId, {
            clearancePhase: phase,
          });
        }),
      ),
  };
}
