import { Effect, Schema } from "effect";

import { SynzaError } from "synza/error";

import {
  clearPendingAction,
  readPendingAction,
  type PendingActionColumns,
} from "#internal/pendingAction.ts";
import { stripeApiVersion } from "#internal/stripeRequest.ts";

import type { PurchaseOperation, PurchaseTables } from "./purchase.storage.ts";

export type PaidTransitionStep =
  | "releaseSchedule"
  | "clearCancellation"
  | "configureCardCollection"
  | "upgrade"
  | "createSchedule"
  | "updateSchedule"
  | "cancelAtPeriodEnd";
export type PaidTransitionAction =
  | {
      readonly kind: "createSchedule";
      readonly sourceSubscriptionId: string;
    }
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
      /** Capture only for a new action. Reentry uses its frozen source phase. */
      readonly sourcePhase: () => unknown;
    };
export type PurchaseActionColumns = PendingActionColumns & {
  pendingActionKind: PaidTransitionStep | "checkout" | null;
  pendingTargetId: string | null;
  pendingPriceId: string | null;
  pendingProductId: string | null;
  pendingSuccessUrl: string | null;
  pendingCancelUrl: string | null;
  pendingProrationSecond: number | null;
  pendingSourcePhase: unknown;
};
export const clearPurchaseAction = {
  ...clearPendingAction,
  pendingActionKind: null,
  pendingTargetId: null,
  pendingPriceId: null,
  pendingProductId: null,
  pendingSuccessUrl: null,
  pendingCancelUrl: null,
  pendingProrationSecond: null,
  pendingSourcePhase: null,
} as const;

type Parameters = typeof Schema.JsonObject.Type;
/** Rebuilt transport context, not a stored request envelope. */
export type PurchaseRequest = {
  readonly requestId: string;
  readonly step: PaidTransitionStep | undefined;
  readonly outcome: "unresolved" | "verifiedResult" | "confirmedFailure";
  readonly accountId: string;
  readonly livemode: boolean;
  readonly method: "POST";
  readonly route: string;
  readonly apiVersion: string;
  readonly firstAttemptAt: Date;
  readonly senderFinishedAt: Date | undefined;
  readonly targetResourceId: string | undefined;
  readonly observedResourceId: string | undefined;
  readonly parameters: Parameters;
};
const invalid = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "The native purchase action is incomplete or inconsistent.",
  });
const sameParameters = Schema.toEquivalence(Schema.JsonObject);
export const samePurchaseRequest = (left: PurchaseRequest, right: PurchaseRequest) =>
  left.requestId === right.requestId &&
  left.step === right.step &&
  left.accountId === right.accountId &&
  left.livemode === right.livemode &&
  left.apiVersion === right.apiVersion &&
  left.firstAttemptAt.getTime() === right.firstAttemptAt.getTime() &&
  left.targetResourceId === right.targetResourceId &&
  sameParameters(left.parameters, right.parameters);

export const buildPurchaseRequest = Effect.fnUntraced(function* (
  operation: PurchaseOperation,
  version: PurchaseTables["synza_products"]["_rowType"] | undefined,
  stripeCustomerId?: string,
) {
  const base = yield* Effect.try({
    try: () => readPendingAction(operation),
    catch: invalid,
  });
  if (!base) {
    if (
      Object.keys(clearPurchaseAction).some(
        (key) => operation[key as keyof PurchaseActionColumns] !== null,
      )
    )
      return yield* Effect.fail(invalid());
    return undefined;
  }
  const kind = operation.pendingActionKind;
  if (
    !kind ||
    !operation.accountId ||
    operation.livemode === null ||
    base.apiVersion !== stripeApiVersion
  )
    return yield* Effect.fail(invalid());
  const metadata = {
    synza_operation_id: operation.id,
    synza_plan_version_id: operation.planVersionId,
    synza_request_id: base.requestId,
    ...(kind === "checkout" ? {} : { synza_transition_step: kind }),
  };
  let route: string;
  let targetResourceId: string | undefined;
  let observedResourceId: string | undefined;
  let parameters: Parameters;
  const source = operation.sourceSubscriptionId;
  if (kind === "checkout") {
    // Callers that only resolve ownership can use the immutable association
    // supplied by their existing Customer boundary.
    if (
      !stripeCustomerId ||
      !operation.pendingPriceId ||
      !operation.pendingProductId ||
      !operation.pendingSuccessUrl ||
      !operation.pendingCancelUrl ||
      !version?.currency
    )
      return yield* Effect.fail(invalid());
    route = "/v1/checkout/sessions";
    observedResourceId = operation.checkoutSessionId ?? undefined;
    const checkoutMetadata = { ...metadata, synza_product_id: operation.pendingProductId };
    parameters = {
      mode: "subscription",
      customer: stripeCustomerId,
      currency: version.currency,
      allowed_payment_method_types: ["card"],
      adaptive_pricing: { enabled: false },
      allow_promotion_codes: false,
      client_reference_id: operation.id,
      line_items: [{ price: operation.pendingPriceId, quantity: 1 }],
      success_url: operation.pendingSuccessUrl,
      cancel_url: operation.pendingCancelUrl,
      metadata: checkoutMetadata,
      subscription_data: { metadata: checkoutMetadata },
    };
  } else if (!source) return yield* Effect.fail(invalid());
  else if (kind === "releaseSchedule") {
    if (!operation.pendingTargetId) return yield* Effect.fail(invalid());
    targetResourceId = operation.pendingTargetId;
    route = `/v1/subscription_schedules/${targetResourceId}/release`;
    parameters = { preserve_cancel_date: true };
  } else if (kind === "createSchedule") {
    route = "/v1/subscription_schedules";
    parameters = { from_subscription: source };
    observedResourceId = operation.originalScheduleId ?? undefined;
  } else if (kind === "updateSchedule") {
    if (
      !operation.originalScheduleId ||
      !operation.pendingPriceId ||
      !version?.billingInterval ||
      !operation.preparedSourcePeriodEndsAt
    )
      return yield* Effect.fail(invalid());
    const current = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(
      operation.pendingSourcePhase,
    ).pipe(Effect.mapError(invalid));
    const boundary = operation.preparedSourcePeriodEndsAt.getTime() / 1000;
    targetResourceId = operation.originalScheduleId;
    route = `/v1/subscription_schedules/${targetResourceId}`;
    observedResourceId = operation.scheduleUpdateRequestId ? targetResourceId : undefined;
    parameters = {
      end_behavior: "release",
      proration_behavior: "none",
      metadata,
      phases: [
        current,
        {
          start_date: boundary,
          duration: { interval: version.billingInterval, interval_count: 1 },
          items: [{ price: operation.pendingPriceId, quantity: 1 }],
          metadata,
          proration_behavior: "none",
          billing_cycle_anchor: "phase_start",
          collection_method: "charge_automatically",
        },
      ],
    };
  } else {
    targetResourceId = source;
    route = `/v1/subscriptions/${source}`;
    if (kind === "upgrade") {
      if (
        !operation.preparedSourceItemId ||
        !operation.pendingPriceId ||
        operation.pendingProrationSecond === null
      )
        return yield* Effect.fail(invalid());
      parameters = {
        payment_behavior: "pending_if_incomplete",
        proration_behavior: "always_invoice",
        billing_cycle_anchor: { type: "unchanged" },
        proration_date: operation.pendingProrationSecond,
        items: [
          {
            id: operation.preparedSourceItemId,
            price: operation.pendingPriceId,
            quantity: 1,
          },
        ],
        metadata,
      };
      observedResourceId = operation.upgradeInvoiceId ?? undefined;
    } else if (kind === "configureCardCollection") {
      parameters = { payment_settings: { payment_method_types: ["card"] }, metadata };
    } else {
      parameters = { cancel_at_period_end: kind === "cancelAtPeriodEnd", metadata };
      observedResourceId =
        kind === "cancelAtPeriodEnd" && operation.sourceCancellationRequestId ? source : undefined;
    }
  }
  return {
    requestId: base.requestId,
    step: kind === "checkout" ? undefined : kind,
    outcome: base.outcome,
    accountId: operation.accountId,
    livemode: operation.livemode,
    method: "POST" as const,
    route,
    apiVersion: base.apiVersion,
    firstAttemptAt: base.firstAttemptAt,
    senderFinishedAt: base.senderFinishedAt ?? undefined,
    targetResourceId,
    observedResourceId,
    parameters,
  } satisfies PurchaseRequest;
});
