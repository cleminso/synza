import { DateTime, Effect, Predicate, Schema, Struct } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { billingOperationError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import { isWithinStripeRetryWindow, stripeRequestOptions } from "#internal/stripeRequest.ts";
import {
  RequestStepSchema,
  RetainedRequestsReadSchema,
  UpgradeParametersSchema,
  type PaidTransitionStep as PaidTransitionStepValue,
  type RequestStep,
} from "#jazz/stripe.payloads.ts";

import {
  checkOperationCorrelation,
  compactAcceptedRequests,
  prepareOperationScope,
  verifiedPaidRequestCorrelation,
} from "./acceptedRequestEvidence.ts";
import { type PurchaseOperation, type PurchaseTables } from "./purchase.storage.ts";
import { readPreparedSource, type PreparedSourceColumns } from "./subscriptionFacts.ts";

export const sameOriginalPaidRequest = Schema.toEquivalence(
  RequestStepSchema.mapFields(
    Struct.pick([
      "requestId",
      "step",
      "accountId",
      "livemode",
      "method",
      "route",
      "apiVersion",
      "parameters",
      "firstAttemptAt",
      "targetResourceId",
      "ownedEmptyMetadataKeys",
    ]),
  ),
);

export type PaidTransitionStep = PaidTransitionStepValue;

export type PaidTransitionClearance =
  | { readonly kind: "scheduleReleased"; readonly scheduleId: string }
  | { readonly kind: "cancellationCleared"; readonly subscriptionId: string };

export const transitionStepMetadataKey = "synza_transition_step";
export const transitionRequestMetadataKey = "synza_request_id";
export const transitionOperationMetadataKey = "synza_operation_id";
export const transitionVersionMetadataKey = "synza_plan_version_id";

export const paidTransitionError = (message: string) =>
  new SynzaError({ code: "OUTCOME_UNKNOWN", message });

function hasConsistentPaidStep(request: RequestStep) {
  if (request.step === undefined)
    return request.method === "POST" && request.route === "/v1/checkout/sessions";
  if (!request.parameters) return false;
  if (request.step === "createSchedule" || request.step === "releaseSchedule") return true;
  const metadata = request.parameters.metadata;
  return (
    Predicate.isObjectOrArray(metadata) &&
    transitionStepMetadataKey in metadata &&
    metadata[transitionStepMetadataKey] === request.step
  );
}

// @lat: [[stripe#Operation identity and correlation]]
// Execution and notification binding interpret the same frozen request.
// Destination authority and permission to send or accept remain caller-owned.
export const decodeUpgradeRequest = Effect.fnUntraced(function* (
  request: RequestStep,
  operation: PreparedSourceColumns &
    Pick<PurchaseOperation, "id" | "planVersionId" | "sourceSubscriptionId">,
) {
  const source = yield* Effect.try({
    try: () => readPreparedSource(operation),
    catch: () => paidTransitionError("The frozen upgrade source is invalid."),
  });
  if (!source)
    return yield* Effect.fail(paidTransitionError("The frozen upgrade source is missing."));
  const parameters = yield* Schema.decodeUnknownEffect(UpgradeParametersSchema, {
    onExcessProperty: "error",
  })(request.parameters);
  if (
    !source.invoiceId ||
    request.method !== "POST" ||
    request.route !== `/v1/subscriptions/${operation.sourceSubscriptionId}` ||
    request.targetResourceId !== operation.sourceSubscriptionId ||
    request.apiVersion !== stripeRequestOptions.apiVersion ||
    parameters.metadata.synza_operation_id !== operation.id ||
    parameters.metadata.synza_plan_version_id !== operation.planVersionId ||
    parameters.metadata.synza_request_id !== request.requestId
  )
    return yield* Effect.fail(paidTransitionError("The frozen upgrade request is invalid."));
  if (parameters.items[0].id !== source.itemId)
    return yield* Effect.fail(paidTransitionError("The frozen upgrade source item differs."));
  return { context: source, parameters };
});

/** Each method accepts only database work. Provider calls run between these methods. */
export type PaidTransitionStore = {
  readonly read: () => Effect.Effect<
    {
      readonly requests: readonly RequestStep[];
      readonly originalScheduleId: string | null;
    },
    SynzaError
  >;
  readonly prepare: (
    step: PaidTransitionStep,
    route: string,
    targetResourceId: string | undefined,
    parameters: (requestId: string) => unknown,
  ) => Effect.Effect<{ readonly request: RequestStep; readonly send: boolean }, SynzaError>;
  readonly claimRetry: (request: RequestStep) => Effect.Effect<RequestStep | undefined, SynzaError>;
  readonly finish: (request: RequestStep) => Effect.Effect<void, SynzaError>;
  readonly confirm: (
    request: RequestStep,
    observedResourceId: string,
    clearance?: PaidTransitionClearance,
    expectedSenderFinishedAt?: string,
  ) => Effect.Effect<void, SynzaError>;
};

// @lat: [[stripe#Remote execution and local acceptance]]
// Freeze one request per selected provider step. A checkpoint failure leaves the
// original request unresolved; neither a new key nor a new retry origin is allowed.
export function makePaidTransitionStore(options: {
  readonly db: JazzDb;
  readonly tables: PurchaseTables;
  readonly operationId: string;
  readonly accountId: string;
  readonly livemode: boolean;
  /** Database-only: clear the corresponding local future intent in this same transaction. */
  readonly acceptClearance: (
    tx: JazzTransaction,
    operation: PurchaseOperation,
    clearance: PaidTransitionClearance,
  ) => Effect.Effect<void, SynzaError>;
}): PaidTransitionStore {
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(billingOperationError));
  const read = Effect.fnUntraced(function* (
    tx: JazzTransaction,
    allowDisabledForSenderFinish = false,
  ) {
    const rows = yield* tx.all(
      options.tables.synza_stripe_subscription.where({ id: options.operationId }),
    );
    const operation = rows[0];
    if (
      rows.length !== 1 ||
      !operation ||
      (!allowDisabledForSenderFinish && operation.outcome !== "unresolved")
    ) {
      return yield* Effect.fail(paidTransitionError("The original paid transition is not open."));
    }
    const customers = yield* tx.all(
      options.tables.synza_customers.where({ id: operation.customerId }),
    );
    if (
      customers.length !== 1 ||
      (!allowDisabledForSenderFinish && customers[0]?.removalId !== null)
    ) {
      return yield* Effect.fail(
        new SynzaError({ code: "CONFLICT", message: "Customer removal is in progress." }),
      );
    }
    const requests =
      operation.retainedRequests === null
        ? []
        : yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
            operation.retainedRequests,
          ).pipe(
            Effect.mapError(() =>
              paidTransitionError("Paid transition request evidence is invalid."),
            ),
          );
    // Missing classification must not hide an earlier paid request and admit a
    // replacement. Checkout creation is the only non-paid-step request here.
    if (!requests.every(hasConsistentPaidStep))
      return yield* Effect.fail(
        paidTransitionError("Paid transition request step evidence is invalid."),
      );
    yield* checkOperationCorrelation(operation, requests);
    if (
      operation.accountId !== null &&
      (operation.accountId !== options.accountId || operation.livemode !== options.livemode)
    )
      return yield* Effect.fail(paidTransitionError("The original paid scope differs."));
    return { operation, requests, originalScheduleId: operation.originalScheduleId };
  });
  const findOriginal = (requests: readonly RequestStep[], original: RequestStep) => {
    const matches = requests.filter((request) => request.requestId === original.requestId);
    return matches.length === 1 ? matches[0] : undefined;
  };
  return {
    read: () => transaction(read),
    prepare: (step, route, targetResourceId, parameters) =>
      transaction((tx) =>
        Effect.gen(function* () {
          const { operation, requests } = yield* read(tx);
          const scope = yield* Effect.try({
            try: () => prepareOperationScope(operation, options),
            catch: () => paidTransitionError("The original paid scope differs."),
          });
          if (
            step === "updateSchedule" &&
            (!targetResourceId ||
              (operation.originalScheduleId !== null &&
                operation.originalScheduleId !== targetResourceId))
          )
            return yield* Effect.fail(paidTransitionError("The original schedule differs."));
          yield* Effect.try({
            try: () => readPreparedSource(operation, true),
            catch: () => paidTransitionError("Provider work requires a prepared source."),
          });
          const matches = requests.filter((request) => request.step === step);
          if (matches.length > 1)
            return yield* Effect.fail(
              paidTransitionError("The paid transition has conflicting requests."),
            );
          const original = matches[0];
          if (original) {
            if (
              original.route !== route ||
              original.targetResourceId !== targetResourceId ||
              original.accountId !== options.accountId ||
              original.livemode !== options.livemode
            )
              return yield* Effect.fail(
                paidTransitionError("The original paid request belongs to another target."),
              );
            return { request: original, send: false };
          }
          if (
            (step === "upgrade" && operation.upgradeRequestId !== null) ||
            (step === "cancelAtPeriodEnd" && operation.sourceCancellationRequestId !== null) ||
            (step === "createSchedule" && operation.originalScheduleId !== null) ||
            (step === "updateSchedule" && operation.scheduleUpdateRequestId !== null)
          )
            return yield* Effect.fail(paidTransitionError("Original request context is missing."));
          if (requests.some((request) => request.outcome === "unresolved")) {
            return yield* Effect.fail(
              paidTransitionError("An earlier provider step requires reconciliation."),
            );
          }
          const requestId = crypto.randomUUID();
          const originalParameters = yield* Effect.try({
            try: () => parameters(requestId),
            catch: (error) =>
              error instanceof SynzaError
                ? error
                : paidTransitionError("Provider parameters cannot be prepared."),
          });
          const frozen = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(
            originalParameters,
          ).pipe(
            Effect.mapError(() => paidTransitionError("Provider parameters cannot be retained.")),
          );
          const now = yield* DateTime.nowAsDate;
          const request: RequestStep = {
            requestId,
            step,
            outcome: "unresolved",
            method: "POST",
            route,
            accountId: options.accountId,
            livemode: options.livemode,
            apiVersion: stripeRequestOptions.apiVersion,
            firstAttemptAt: now.toISOString(),
            parameters: frozen,
            ...(targetResourceId === undefined ? {} : { targetResourceId }),
          };
          if (!hasConsistentPaidStep(request))
            return yield* Effect.fail(
              paidTransitionError("Paid transition request step evidence is invalid."),
            );
          yield* tx.update(options.tables.synza_stripe_subscription, options.operationId, {
            ...scope,
            ...(step === "updateSchedule" ? { originalScheduleId: targetResourceId! } : {}),
            retainedRequests: [...requests, request],
            updatedAt: now,
          });
          return { request, send: true };
        }),
      ),
    claimRetry: (original) =>
      transaction((tx) =>
        Effect.gen(function* () {
          const { requests } = yield* read(tx);
          const request = findOriginal(requests, original);
          const now = yield* DateTime.nowAsDate;
          if (
            !request ||
            !sameOriginalPaidRequest(request, original) ||
            request.outcome !== "unresolved" ||
            !request.senderFinishedAt ||
            !isWithinStripeRetryWindow(request.firstAttemptAt, now.getTime())
          )
            return undefined;
          const claimed = { ...request };
          delete claimed.senderFinishedAt;
          yield* tx.update(options.tables.synza_stripe_subscription, options.operationId, {
            retainedRequests: requests.map((item) =>
              item.requestId === request.requestId ? claimed : item,
            ),
            updatedAt: now,
          });
          return claimed;
        }),
      ),
    finish: (original) =>
      transaction((tx) =>
        Effect.gen(function* () {
          // @lat: [[stripeExecution#Customer removal coordination]]
          // Disable blocks billing, not proof that an already admitted sender stopped.
          // This exception changes only bookkeeping on that exact retained request.
          const { operation, requests } = yield* read(tx, true);
          const request = findOriginal(requests, original);
          const completed =
            operation.outcome === "accepted" ||
            operation.outcome === "scheduled" ||
            operation.outcome === "terminalUnpaid";
          const metadata = original.parameters?.metadata;
          const belongsToOperation =
            original.step === "createSchedule" ||
            original.step === "releaseSchedule" ||
            (Predicate.isObjectOrArray(metadata) &&
              transitionOperationMetadataKey in metadata &&
              metadata[transitionOperationMetadataKey] === operation.id &&
              transitionVersionMetadataKey in metadata &&
              metadata[transitionVersionMetadataKey] === operation.planVersionId &&
              transitionRequestMetadataKey in metadata &&
              metadata[transitionRequestMetadataKey] === original.requestId);
          const correlatedRequestId =
            original.step === "upgrade"
              ? operation.upgradeRequestId
              : original.step === "cancelAtPeriodEnd"
                ? operation.sourceCancellationRequestId
                : original.step === "createSchedule"
                  ? operation.scheduleCreateRequestId
                  : original.step === "updateSchedule"
                    ? operation.scheduleUpdateRequestId
                    : undefined;
          // Completion can retire the whole step. No bookkeeping remains to write,
          // and a delayed sender must not restore a body or touch another owner.
          if (
            completed &&
            !requests.some((item) => item.requestId === original.requestId) &&
            (correlatedRequestId === undefined || correlatedRequestId === original.requestId) &&
            original.accountId === options.accountId &&
            original.livemode === options.livemode &&
            original.step !== undefined &&
            hasConsistentPaidStep(original) &&
            belongsToOperation
          )
            return;
          if (
            !request ||
            request.accountId !== options.accountId ||
            request.livemode !== options.livemode ||
            !sameOriginalPaidRequest(request, original) ||
            request.method !== "POST" ||
            request.apiVersion !== stripeRequestOptions.apiVersion ||
            !request.firstAttemptAt ||
            !request.parameters ||
            !request.step
          )
            return yield* Effect.fail(
              paidTransitionError("The original paid request is unavailable or inconsistent."),
            );
          const now = yield* DateTime.nowAsDate;
          const finishedRequests = requests.map((item) =>
            item.requestId === request.requestId
              ? { ...item, senderFinishedAt: now.toISOString() }
              : item,
          );
          const assignments =
            operation.outcome === "scheduled" && operation.resultAssignmentId
              ? yield* tx.all(
                  options.tables.synza_subscriptions.where({ customerId: operation.customerId }),
                )
              : [];
          const retired = assignments.some(
            (assignment) =>
              assignment.id === operation.resultAssignmentId &&
              assignment.phase === "ended" &&
              assignment.activationAcceptedAt === null,
          );
          yield* tx.update(options.tables.synza_stripe_subscription, options.operationId, {
            retainedRequests:
              operation.outcome === "accepted" || operation.outcome === "terminalUnpaid" || retired
                ? compactAcceptedRequests(operation, finishedRequests)
                : finishedRequests,
            updatedAt: now,
          });
        }),
      ),
    confirm: (original, observedResourceId, clearance, expectedSenderFinishedAt) =>
      transaction((tx) =>
        Effect.gen(function* () {
          const { operation, requests } = yield* read(tx);
          const request = findOriginal(requests, original);
          if (
            !request ||
            !sameOriginalPaidRequest(request, original) ||
            request.outcome === "confirmedFailure" ||
            (expectedSenderFinishedAt !== undefined &&
              request.senderFinishedAt !== expectedSenderFinishedAt)
          ) {
            return yield* Effect.fail(
              paidTransitionError("The original paid request cannot accept this result."),
            );
          }
          if (
            request.observedResourceId !== undefined &&
            request.observedResourceId !== observedResourceId
          ) {
            return yield* Effect.fail(
              paidTransitionError("The original paid request has conflicting results."),
            );
          }
          if (request.outcome === "verifiedResult") return;
          const correlation = yield* Effect.try({
            try: () => verifiedPaidRequestCorrelation(operation, request, observedResourceId),
            catch: () => paidTransitionError("The original paid result conflicts."),
          });
          // @lat: [[subscriptions#Conflicting and future changes]]
          // This checkpoint survives subsequent failed payment. It is not rolled back
          // with the eventual upgrade outcome or deferred until target activation.
          if (clearance) yield* options.acceptClearance(tx, operation, clearance);
          const now = yield* DateTime.nowAsDate;
          yield* tx.update(options.tables.synza_stripe_subscription, options.operationId, {
            ...correlation,
            retainedRequests: requests.map((item) =>
              item.requestId === request.requestId
                ? {
                    ...item,
                    outcome: "verifiedResult",
                    observedResourceId,
                  }
                : item,
            ),
            updatedAt: now,
          });
        }),
      ),
  };
}
