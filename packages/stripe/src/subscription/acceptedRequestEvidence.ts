import { Effect } from "effect";

import { SynzaError } from "synza/error";

import type { RequestStep } from "#jazz/stripe.payloads.ts";

export type OperationCorrelation = {
  readonly accountId: string | null;
  readonly livemode: boolean | null;
  readonly upgradeRequestId: string | null;
  readonly upgradeInvoiceId: string | null;
  readonly originalScheduleId: string | null;
  readonly scheduleCreateRequestId: string | null;
  readonly scheduleUpdateRequestId: string | null;
  readonly sourceCancellationRequestId: string | null;
};

const invalid = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Original operation correlation is incomplete or conflicting.",
  });

// @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
// Native facts are independent checkpoints, not a second request transcript.
export function assertOperationCorrelation(
  operation: OperationCorrelation & { readonly sourceSubscriptionId: string | null },
  requests: readonly RequestStep[] = [],
) {
  if (
    (operation.accountId !== null && !operation.accountId) ||
    (operation.upgradeInvoiceId !== null && !operation.upgradeInvoiceId) ||
    (operation.originalScheduleId !== null && !operation.originalScheduleId) ||
    (operation.accountId === null) !== (operation.livemode === null) ||
    (operation.upgradeRequestId === null) !== (operation.upgradeInvoiceId === null) ||
    ((operation.scheduleCreateRequestId !== null || operation.scheduleUpdateRequestId !== null) &&
      operation.originalScheduleId === null) ||
    ((operation.upgradeRequestId !== null ||
      operation.originalScheduleId !== null ||
      operation.sourceCancellationRequestId !== null ||
      requests.length > 0) &&
      operation.accountId === null) ||
    ((operation.upgradeRequestId !== null ||
      operation.originalScheduleId !== null ||
      operation.sourceCancellationRequestId !== null) &&
      operation.sourceSubscriptionId === null) ||
    new Set(requests.map((request) => request.requestId)).size !== requests.length
  )
    throw invalid();
  const steps = new Set<string>();
  for (const request of requests) {
    if (
      !request.method ||
      !request.route ||
      !request.apiVersion ||
      !request.firstAttemptAt ||
      !request.parameters
    )
      throw invalid();
    if (request.accountId !== operation.accountId || request.livemode !== operation.livemode)
      throw invalid();
    if (request.step === undefined && request.route !== "/v1/checkout/sessions") throw invalid();
    if (request.step && steps.has(request.step)) throw invalid();
    if (request.step) steps.add(request.step);
    let requestId: string | null = null;
    let resourceId: string | null = null;
    switch (request.step) {
      case "upgrade":
        requestId = operation.upgradeRequestId;
        resourceId = operation.upgradeInvoiceId;
        break;
      case "cancelAtPeriodEnd":
        requestId = operation.sourceCancellationRequestId;
        resourceId = operation.sourceSubscriptionId;
        break;
      case "createSchedule":
        requestId = operation.scheduleCreateRequestId;
        resourceId = operation.originalScheduleId;
        break;
      case "updateSchedule":
        requestId = operation.scheduleUpdateRequestId;
        resourceId = operation.originalScheduleId;
        break;
      default:
        continue;
    }
    if (
      (requestId !== null && requestId !== request.requestId) ||
      (requestId !== null && request.outcome !== "verifiedResult") ||
      (requestId !== null &&
        request.observedResourceId !== undefined &&
        request.observedResourceId !== resourceId) ||
      (request.outcome === "verifiedResult" &&
        (requestId === null || !resourceId || request.observedResourceId !== resourceId))
    )
      throw invalid();
  }
}

export const checkOperationCorrelation = (
  operation: Parameters<typeof assertOperationCorrelation>[0],
  requests: readonly RequestStep[] = [],
) =>
  Effect.try({
    try: () => assertOperationCorrelation(operation, requests),
    catch: () => invalid(),
  });

export function prepareOperationScope(
  operation: OperationCorrelation & { readonly sourceSubscriptionId: string | null },
  scope: { readonly accountId: string; readonly livemode: boolean },
) {
  assertOperationCorrelation(operation);
  if (
    operation.accountId !== null &&
    (operation.accountId !== scope.accountId || operation.livemode !== scope.livemode)
  )
    throw invalid();
  return { accountId: scope.accountId, livemode: scope.livemode };
}

export function verifiedPaidRequestCorrelation(
  operation: OperationCorrelation & { readonly sourceSubscriptionId: string | null },
  request: RequestStep,
  observedResourceId: string,
): Partial<OperationCorrelation> {
  const scope = prepareOperationScope(operation, {
    accountId: request.accountId ?? "",
    livemode: request.livemode ?? false,
  });
  if (!request.accountId || request.livemode === undefined || !observedResourceId) throw invalid();
  let changes: Partial<OperationCorrelation> = {};
  switch (request.step) {
    case "upgrade":
      changes = { upgradeRequestId: request.requestId, upgradeInvoiceId: observedResourceId };
      break;
    case "cancelAtPeriodEnd":
      if (operation.sourceSubscriptionId !== observedResourceId) throw invalid();
      changes = { sourceCancellationRequestId: request.requestId };
      break;
    case "createSchedule":
      changes = {
        originalScheduleId: observedResourceId,
        scheduleCreateRequestId: request.requestId,
      };
      break;
    case "updateSchedule":
      changes = {
        originalScheduleId: observedResourceId,
        scheduleUpdateRequestId: request.requestId,
      };
      break;
  }
  for (const key of Object.keys(changes) as (keyof OperationCorrelation)[]) {
    if (operation[key] !== null && operation[key] !== changes[key]) throw invalid();
  }
  return { ...scope, ...changes };
}

// @lat: [[stripeExecution#Completion and recovery]]
// Call only after dependent work completes. Active senders and negative closure
// evidence retain their full context; durable correlation stays in native columns.
export function compactAcceptedRequests(
  operation: OperationCorrelation & {
    readonly sourceSubscriptionId: string | null;
    readonly checkoutSessionId: string | null;
  },
  requests: readonly RequestStep[],
): RequestStep[] {
  assertOperationCorrelation(operation, requests);
  return requests.filter((request) => {
    if (
      request.outcome !== "verifiedResult" ||
      !request.senderFinishedAt ||
      !request.observedResourceId
    )
      return true;
    if (request.step) return false;
    return (
      request.route !== "/v1/checkout/sessions" ||
      operation.checkoutSessionId !== request.observedResourceId
    );
  });
}
