import { DateTime, Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import {
  assignmentStateAt,
  billingTransaction,
  clearFutureAssignment,
  scheduleAssignment,
  SynzaError,
  type SubscriptionTables,
  type SubscribeResult,
} from "synza/effect";
import { selectPaidPurchaseTransition } from "../../../synza/src/subscription/purchase.policy.ts";
import { makeStripeClient } from "../internal/stripeClient.ts";
import { stripeRequestOptions } from "../internal/stripeRequest.ts";
import { stripeDestination } from "../internal/stripeDestination.ts";
import {
  AppliedTermsSchema,
  CapturedIntentSchema,
  InvoiceLineEvidenceReadSchema,
  RetainedRequestsReadSchema,
  type AppliedTerms,
  type InvoiceLineEvidence,
  type RequestStep,
} from "../jazz/stripe.payloads.ts";
import { resolveCapturedSelection } from "./purchase.binding.ts";
import { continuePaidTransition, type PaidTransitionContext } from "./paidTransition.provider.ts";
import {
  makePaidTransitionStore,
  paidTransitionError,
  paidTransitionStep,
  type PaidTransitionClearance,
} from "./paidTransition.storage.ts";
import type { PurchaseOperation, PurchaseAssignment } from "./purchase.storage.ts";
import { stripeOperationError } from "../internal/stripeError.ts";
import type { CheckoutOptions, CheckoutTables } from "../checkout/purchase.storage.ts";
import { continueUpgradePurchase } from "./upgradePurchase.service.ts";

type SourceInvoice = { id: string; invoiceId: string; customerId: string; lineEvidence: unknown };
type SourcePeriodEvidence = {
  readonly operationId: string;
  readonly applied: AppliedTerms;
  readonly upgrade: RequestStep | undefined;
};
type SourceInvoiceLine = InvoiceLineEvidence[number] & { readonly invoiceId: string };
export type PaidPurchaseTables = {
  synza_stripe_invoice: TableProxy<SourceInvoice, unknown> & {
    where(filter: { customerId: string }): QueryBuilder<SourceInvoice>;
  };
} & CheckoutTables &
  SubscriptionTables;

// @lat: [[purchases#Reentry and replay]]
// The admitted instant selects the original period, never today's latest period.
// Invoice acceptance fences each line's attribution and service period. Mutable
// item observations cannot substitute a new boundary during recovery.
export const readPaidPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operationId: string,
) {
  const operations = yield* tx.all(tables.synza_stripe_subscription.where({ id: operationId }));
  const operation = operations[0];
  if (operations.length !== 1 || !operation || operation.outcome !== "unresolved") {
    return yield* Effect.fail(paidTransitionError("The original paid purchase is not open."));
  }
  const customers = yield* tx.all(tables.synza_customers.where({ id: operation.customerId }));
  const customer = customers[0];
  if (customers.length !== 1 || !customer || customer.removalId !== null) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Customer lifecycle state changed." }),
    );
  }
  const intent = yield* Schema.decodeUnknownEffect(CapturedIntentSchema)(
    operation.capturedIntent,
  ).pipe(Effect.mapError(() => paidTransitionError("The captured purchase intent is invalid.")));
  const selection = yield* resolveCapturedSelection(tx, tables, customer, operation, intent);
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: operation.customerId }),
  );
  const source = assignments.find((row) => row.id === operation.sourceAssignmentId);
  const versions = yield* tx.all(tables.synza_products);
  const sourceVersion = versions.find((row) => row.id === source?.planVersionId);
  const target = versions.find((row) => row.id === operation.planVersionId);
  const now = yield* DateTime.nowAsDate;
  const kind =
    sourceVersion && target
      ? selectPaidPurchaseTransition(
          sourceVersion,
          target,
          operation.requestedTransition === "resume",
        )
      : undefined;
  if (
    !source ||
    !sourceVersion ||
    !target ||
    (assignmentStateAt(source, now) !== "current" &&
      !(
        kind === "crossCurrency" &&
        source.phase === "ended" &&
        selection.source?.id === source.id
      )) ||
    !operation.sourceSubscriptionId
  ) {
    return yield* Effect.fail(paidTransitionError("The captured paid source is unavailable."));
  }
  if (!kind || (kind === "resume" && source.planVersionId !== target.id)) {
    return yield* Effect.fail(
      new SynzaError({
        code: "SERVICE_UNAVAILABLE",
        message: "Financial transition verification is unavailable.",
      }),
    );
  }
  const linked = (yield* tx.all(
    tables.synza_stripe_subscription.where({ customerId: operation.customerId }),
  )).filter(
    (row) =>
      row.outcome === "accepted" &&
      row.resultAssignmentId === source.id &&
      row.planVersionId === source.planVersionId &&
      row.subscriptionId === operation.sourceSubscriptionId &&
      row.appliedTerms !== null,
  );
  const invoices = (yield* tx.all(
    tables.synza_stripe_invoice.where({ customerId: operation.customerId }),
  )).filter((row) => row.lineEvidence !== null);
  const lines: SourceInvoiceLine[] = [];
  for (const invoice of invoices) {
    const evidence = yield* Schema.decodeUnknownEffect(InvoiceLineEvidenceReadSchema)(
      invoice.lineEvidence,
    ).pipe(Effect.mapError(() => paidTransitionError("Source invoice evidence is invalid.")));
    lines.push(...evidence.map((line) => ({ ...line, invoiceId: invoice.invoiceId })));
  }
  const sourceEvidence: SourcePeriodEvidence[] = [];
  for (const row of linked) {
    const requests = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
      row.retainedRequests ?? [],
    ).pipe(Effect.mapError(() => paidTransitionError("Source request evidence is invalid.")));
    const upgrade = requests.find((request) => paidTransitionStep(request) === "upgrade");
    const applied = yield* Schema.decodeUnknownEffect(AppliedTermsSchema)(row.appliedTerms).pipe(
      Effect.mapError(() => paidTransitionError("Source applied terms are invalid.")),
    );
    sourceEvidence.push({ operationId: row.id, applied, upgrade });
  }
  const fact = yield* Effect.try({
    try: () => selectOriginalSourcePeriod(operation, source, sourceEvidence, lines),
    catch: stripeOperationError,
  });
  if (source.phase === "ended" && source.endedAt?.getTime() !== fact.boundary * 1000) {
    return yield* Effect.fail(
      paidTransitionError("The captured source termination differs from its original boundary."),
    );
  }
  const associations = yield* tx.all(
    tables.synza_stripe_customer.where({ customerId: operation.customerId }),
  );
  const association = associations[0];
  const mappings = yield* tx.all(
    tables.synza_stripe_product.where({ planVersionId: sourceVersion.id }),
  );
  const sourceMapping = mappings[0];
  if (
    associations.length !== 1 ||
    !association?.stripeCustomerId ||
    mappings.length !== 1 ||
    !sourceMapping?.mappingVerifiedAt ||
    sourceMapping.stripePriceId !== fact.priceId ||
    !sourceMapping.publicationScope
  ) {
    return yield* Effect.fail(paidTransitionError("Source provider linkage is incomplete."));
  }
  const targetMappings =
    kind === "schedule" || kind === "upgrade"
      ? yield* tx.all(tables.synza_stripe_product.where({ planVersionId: target.id }))
      : [];
  const mapping = targetMappings[0];
  if (
    (kind === "schedule" || kind === "upgrade") &&
    (targetMappings.length !== 1 ||
      !mapping?.mappingVerifiedAt ||
      !mapping.stripePriceId ||
      mapping.publicationScope !== sourceMapping.publicationScope ||
      (target.billingInterval !== "month" && target.billingInterval !== "year"))
  ) {
    return yield* Effect.fail(paidTransitionError("The captured target mapping is incomplete."));
  }
  return {
    operation,
    source,
    target,
    sourceVersion,
    kind,
    fact,
    stripeCustomerId: association.stripeCustomerId,
    scope: sourceMapping.publicationScope,
    targetPriceId: mapping?.stripePriceId ?? undefined,
    sourceProductId: sourceMapping.stripeProductId,
  };
});

function selectOriginalSourcePeriod(
  operation: PurchaseOperation,
  source: PurchaseAssignment,
  evidence: readonly SourcePeriodEvidence[],
  lines: readonly SourceInvoiceLine[],
) {
  const facts: Array<{
    itemId: string;
    priceId: string;
    boundary: number;
    periodStartsAt: number;
    invoiceId: string;
    operationId: string;
  }> = [];
  for (const { operationId, applied, upgrade } of evidence) {
    const periods = lines.filter(
      (line) =>
        line.operationId === operationId &&
        line.assignmentId === source.id &&
        line.subscriptionId === operation.sourceSubscriptionId &&
        line.subscriptionItemId === applied.subscriptionItemId &&
        line.priceId === applied.priceId &&
        (!line.proration ||
          (upgrade?.upgradeContext !== undefined &&
            upgrade.observedResourceId === line.invoiceId &&
            upgrade.upgradeContext.periodEndsAt === Date.parse(line.periodEndsAt) / 1000)) &&
        Date.parse(line.periodStartsAt) <= operation.recordedAt.getTime() &&
        operation.recordedAt.getTime() < Date.parse(line.periodEndsAt),
    );
    for (const period of periods) {
      const boundary = Date.parse(period.periodEndsAt) / 1000;
      if (!Number.isSafeInteger(boundary)) continue;
      facts.push({
        itemId: applied.subscriptionItemId,
        priceId: applied.priceId,
        boundary,
        periodStartsAt: period.proration
          ? upgrade!.upgradeContext!.periodStartsAt
          : Date.parse(period.periodStartsAt) / 1000,
        invoiceId: period.invoiceId,
        operationId,
      });
    }
  }
  const fact = facts[0];
  if (
    !fact ||
    facts.some(
      (value) =>
        value.itemId !== fact.itemId ||
        value.priceId !== fact.priceId ||
        value.boundary !== fact.boundary,
    )
  ) {
    throw paidTransitionError("The original source item and boundary cannot be established.");
  }
  return fact;
}

const readFuturePurchases = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operation: PurchaseOperation,
) {
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: operation.customerId }),
  );
  const operations = yield* tx.all(
    tables.synza_stripe_subscription.where({ customerId: operation.customerId }),
  );
  const now = yield* DateTime.nowAsDate;
  return yield* Effect.try({
    try: () =>
      operations.filter(
        (row) =>
          row.id !== operation.id &&
          (row.outcome === "scheduled" || row.outcome === "accepted") &&
          row.sourceAssignmentId === operation.sourceAssignmentId &&
          assignments.some(
            (assignment) =>
              assignment.id === row.resultAssignmentId &&
              assignmentStateAt(assignment, now) === "future",
          ),
      ),
    catch: stripeOperationError,
  });
});

export const clearLocalFuture = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operation: PurchaseOperation,
  clearance: PaidTransitionClearance,
) {
  const current = yield* readPaidPurchase(tx, tables, operation.id);
  const candidates = (yield* readFuturePurchases(tx, tables, operation)).filter((row) =>
    clearance.kind === "scheduleReleased"
      ? row.subscriptionScheduleId === clearance.scheduleId
      : row.sourceSubscriptionId === clearance.subscriptionId &&
        row.subscriptionScheduleId === null,
  );
  const now = yield* DateTime.nowAsDate;
  for (const future of candidates) {
    if (!future.resultAssignmentId)
      return yield* Effect.fail(paidTransitionError("Future assignment linkage is missing."));
    // @lat: [[purchases#Reentry and replay]]
    // Retiring future access does not rewrite an accepted purchase's replay.
    yield* clearFutureAssignment(tx, tables, {
      customerRowId: operation.customerId,
      sourceAssignmentId: current.source.id,
      futureAssignmentId: future.resultAssignmentId,
      now,
    });
  }
  const linked = yield* tx.all(
    tables.synza_stripe_subscription.where({ customerId: operation.customerId }),
  );
  for (const row of linked.filter(
    (row) =>
      row.outcome === "accepted" &&
      row.resultAssignmentId === current.source.id &&
      row.subscriptionId === operation.sourceSubscriptionId,
  )) {
    yield* tx.update(tables.synza_stripe_subscription, row.id, {
      ...(clearance.kind === "scheduleReleased"
        ? { subscriptionScheduleId: null }
        : { cancelAtPeriodEnd: false }),
      updatedAt: now,
    });
  }
});

export const continuePaidPurchase = Effect.fnUntraced(function* (
  options: Omit<CheckoutOptions, "tables"> & { readonly tables: PaidPurchaseTables },
  operationId: string,
): Effect.fn.Return<{ readonly changed: boolean; readonly result: SubscribeResult }, SynzaError> {
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(stripeOperationError));
  const captured = yield* transaction((tx) => readPaidPurchase(tx, options.tables, operationId));
  if (captured.kind === "upgrade") return yield* continueUpgradePurchase(options, operationId);
  if (captured.kind === "crossCurrency") {
    return yield* Effect.fail(
      paidTransitionError("Checkout must verify the target before source cancellation."),
    );
  }
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
  const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(() => paidTransitionError("Stripe destination is unavailable.")),
  );
  if (destination.scope !== captured.scope)
    return yield* Effect.fail(paidTransitionError("The source belongs to another Stripe scope."));
  const context: PaidTransitionContext = {
    kind: captured.kind,
    operationId,
    planVersionId: captured.target.id,
    accountId: destination.accountId,
    livemode: destination.livemode,
    stripeCustomerId: captured.stripeCustomerId,
    sourceSubscriptionId: captured.operation.sourceSubscriptionId!,
    sourceItemId: captured.fact.itemId,
    sourcePriceId: captured.fact.priceId,
    boundary: captured.fact.boundary,
    targetPriceId: captured.targetPriceId,
    targetInterval: captured.target.billingInterval ?? undefined,
  };
  const store = makePaidTransitionStore({
    ...options,
    operationId,
    accountId: destination.accountId,
    livemode: destination.livemode,
    acceptClearance: (tx, operation, clearance) =>
      clearLocalFuture(tx, options.tables, operation, clearance).pipe(
        Effect.mapError(stripeOperationError),
      ),
  });
  const facts = yield* continuePaidTransition({ ...options, stripe, store }, context);
  const item = facts.subscription.items.data[0];
  if (
    facts.subscription.items.has_more ||
    facts.subscription.items.data.length !== 1 ||
    item?.id !== context.sourceItemId ||
    item.price.id !== context.sourcePriceId ||
    item.quantity !== 1 ||
    item.current_period_end !== context.boundary
  ) {
    return yield* Effect.fail(
      paidTransitionError("Confirmed source terms differ from the captured purchase."),
    );
  }
  return yield* transaction((tx) =>
    Effect.gen(function* () {
      const current = yield* readPaidPurchase(tx, options.tables, operationId);
      if (
        current.fact.boundary !== context.boundary ||
        current.fact.itemId !== context.sourceItemId ||
        current.fact.priceId !== context.sourcePriceId ||
        current.operation.sourceSubscriptionId !== context.sourceSubscriptionId ||
        current.stripeCustomerId !== context.stripeCustomerId ||
        current.scope !== destination.scope ||
        current.target.id !== context.planVersionId ||
        current.kind !== context.kind ||
        current.targetPriceId !== context.targetPriceId
      ) {
        return yield* Effect.fail(paidTransitionError("The captured source evidence changed."));
      }
      const now = yield* DateTime.nowAsDate;
      let resultAssignmentId = current.source.id;
      let status: "accepted" | "scheduled";
      if (facts.kind === "resume") {
        const assignments = yield* tx.all(
          options.tables.synza_subscriptions.where({ customerId: current.operation.customerId }),
        );
        if (
          assignments.some(
            (row) =>
              row.sourceAssignmentId === current.source.id &&
              assignmentStateAt(row, now) === "future",
          )
        ) {
          return yield* Effect.fail(
            paidTransitionError("Local future intent has not been cleared."),
          );
        }
        status = "accepted";
      } else if (facts.kind === "free" || facts.kind === "schedule") {
        // Schedule replacement is local only after Stripe confirms the new intent.
        const prior = yield* readFuturePurchases(tx, options.tables, current.operation);
        for (const row of prior) {
          if (!row.resultAssignmentId)
            return yield* Effect.fail(paidTransitionError("Future assignment linkage is missing."));
          // @lat: [[purchases#Reentry and replay]]
          // The target can retire while its accepted purchase stays historical.
          yield* clearFutureAssignment(tx, options.tables, {
            customerRowId: current.operation.customerId,
            sourceAssignmentId: current.source.id,
            futureAssignmentId: row.resultAssignmentId,
            now,
          });
        }
        resultAssignmentId = yield* scheduleAssignment(tx, options.tables, {
          customerRowId: current.operation.customerId,
          planVersionId: current.target.id,
          sourceAssignmentId: current.source.id,
          scheduledFor: new Date(context.boundary * 1000),
          now,
        });
        status = "scheduled";
      } else return yield* Effect.fail(paidTransitionError("Financial acceptance is unavailable."));
      yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
        outcome: status,
        resultAssignmentId,
        outcomeRecordedAt: now,
        updatedAt: now,
        subscriptionScheduleId: facts.kind === "schedule" ? facts.schedule.id : null,
        ...(facts.kind === "resume"
          ? {
              subscriptionId: context.sourceSubscriptionId,
              cancelAtPeriodEnd: false,
              appliedTerms: {
                subscriptionItemId: context.sourceItemId,
                priceId: context.sourcePriceId,
              },
              itemPeriods: [
                {
                  subscriptionItemId: context.sourceItemId,
                  periodStartAt: new Date(
                    facts.subscription.items.data[0]!.current_period_start * 1000,
                  ).toISOString(),
                  periodEndAt: new Date(context.boundary * 1000).toISOString(),
                },
              ],
            }
          : {}),
      });
      const linked = yield* tx.all(
        options.tables.synza_stripe_subscription.where({
          customerId: current.operation.customerId,
        }),
      );
      for (const row of linked.filter(
        (row) =>
          row.outcome === "accepted" &&
          row.resultAssignmentId === current.source.id &&
          row.subscriptionId === context.sourceSubscriptionId,
      )) {
        yield* tx.update(options.tables.synza_stripe_subscription, row.id, {
          cancelAtPeriodEnd: facts.kind === "free",
          subscriptionScheduleId: facts.kind === "schedule" ? facts.schedule.id : null,
          updatedAt: now,
        });
      }
      return { changed: true, result: { status, paymentUrl: null, requiredAction: null } };
    }),
  );
});
