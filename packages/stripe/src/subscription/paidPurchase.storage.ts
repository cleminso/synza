import { DateTime, Effect, Schema } from "effect";
import type { QueryBuilder } from "jazz-tools";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import { assignmentStateAt, clearFutureAssignment, SynzaError } from "synza/effect";
import { selectPaidPurchaseTransition } from "../../../synza/src/subscription/purchase.policy.ts";
import {
  AppliedTermsSchema,
  CapturedIntentSchema,
  InvoiceLineEvidenceReadSchema,
  RetainedRequestsReadSchema,
  type AppliedTerms,
  type InvoiceLineEvidence,
  type RequestStep,
} from "../jazz/stripe.payloads.ts";
import { resolveCapturedSelection } from "./purchase.storage.ts";
import {
  makePaidTransitionStore,
  paidTransitionError,
  paidTransitionStep,
  type PaidTransitionClearance,
} from "./paidTransition.storage.ts";
import type { PurchaseOperation, PurchaseAssignment } from "./purchase.storage.ts";
import { billingOperationError } from "../../../synza/src/error/billingOperationError.ts";
import type { PaidPurchaseExecutionTables } from "./purchaseExecution.model.ts";
import {
  acceptAssignmentObservation,
  checkAssignmentObservation,
  readAssignmentObservation,
} from "./observation.storage.ts";

export type SourcePeriodEvidence = {
  readonly operationId: string;
  readonly applied: AppliedTerms;
  readonly upgrade: RequestStep | undefined;
};
export type SourceInvoiceLine = InvoiceLineEvidence[number] & { readonly invoiceId: string };
export type PaidPurchaseTables = PaidPurchaseExecutionTables;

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
  const { source, target, sourceVersion } = yield* resolveCapturedSelection(
    tx,
    tables,
    customer,
    operation,
    intent,
  );
  const now = yield* DateTime.nowAsDate;
  const kind = sourceVersion
    ? selectPaidPurchaseTransition(
        sourceVersion,
        target,
        operation.requestedTransition === "resume",
      )
    : undefined;
  if (
    !source ||
    !sourceVersion ||
    (assignmentStateAt(source, now) !== "current" &&
      !(kind === "crossCurrency" && source.phase === "ended")) ||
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
  const lines = yield* readSourceInvoiceLines(tx, tables, operation.customerId);
  const sourceEvidence = yield* Effect.forEach(linked, decodeSourcePeriodEvidence);
  const fact = yield* Effect.try({
    try: () => selectOriginalSourcePeriod(operation, source, sourceEvidence, lines),
    catch: billingOperationError,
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

export const readSourceInvoiceLines = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: {
    readonly synza_stripe_invoice: {
      where(filter: { customerId: string }): QueryBuilder<{
        id: string;
        invoiceId: string;
        lineEvidence: unknown;
      }>;
    };
  },
  customerId: string,
) {
  const invoices = yield* tx.all(tables.synza_stripe_invoice.where({ customerId }));
  const lines: SourceInvoiceLine[] = [];
  for (const invoice of invoices) {
    if (invoice.lineEvidence === null) continue;
    const evidence = yield* Schema.decodeUnknownEffect(InvoiceLineEvidenceReadSchema)(
      invoice.lineEvidence,
    ).pipe(Effect.mapError(() => paidTransitionError("Source invoice evidence is invalid.")));
    lines.push(...evidence.map((line) => ({ ...line, invoiceId: invoice.invoiceId })));
  }
  return lines;
});

export const decodeSourcePeriodEvidence = Effect.fnUntraced(function* (
  row: Pick<PurchaseOperation, "id" | "retainedRequests" | "appliedTerms">,
): Effect.fn.Return<SourcePeriodEvidence, SynzaError> {
  const requests = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
    row.retainedRequests ?? [],
  ).pipe(Effect.mapError(() => paidTransitionError("Source request evidence is invalid.")));
  const applied = yield* Schema.decodeUnknownEffect(AppliedTermsSchema)(row.appliedTerms).pipe(
    Effect.mapError(() => paidTransitionError("Source applied terms are invalid.")),
  );
  return {
    operationId: row.id,
    applied,
    upgrade: requests.find((request) => paidTransitionStep(request) === "upgrade"),
  };
});

// @lat: [[purchases#Reentry and replay]]
// Admission fixes the source period. Renewal and termination can replace
// current item observations, so recovery must use retained invoice evidence.
export function selectOriginalSourcePeriod(
  operation: Pick<PurchaseOperation, "sourceSubscriptionId" | "recordedAt">,
  source: Pick<PurchaseAssignment, "id">,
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

export const readFuturePurchases = Effect.fnUntraced(function* (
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
    catch: billingOperationError,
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
  yield* acceptAssignmentObservation(
    tx,
    tables,
    {
      customerId: operation.customerId,
      assignmentId: current.source.id,
      planVersionId: current.source.planVersionId,
      subscriptionId: operation.sourceSubscriptionId!,
    },
    {
      ...(clearance.kind === "scheduleReleased"
        ? { subscriptionScheduleId: null }
        : { cancelAtPeriodEnd: false }),
      updatedAt: now,
    },
  );
});

// @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
export function makeObservedPaidTransitionStore(
  options: {
    readonly db: JazzDb;
    readonly tables: PaidPurchaseTables;
    readonly operationId: string;
    readonly accountId: string;
    readonly livemode: boolean;
  },
  initialObservation: Effect.Success<ReturnType<typeof readAssignmentObservation>>,
) {
  let observation = initialObservation;
  let clearedObservation: typeof observation | undefined;
  const store = makePaidTransitionStore({
    ...options,
    acceptClearance: (tx, operation, clearance) =>
      Effect.gen(function* () {
        yield* checkAssignmentObservation(tx, options.tables, observation);
        yield* clearLocalFuture(tx, options.tables, operation, clearance);
        clearedObservation = yield* readAssignmentObservation(
          tx,
          options.tables,
          observation.identity,
        );
      }).pipe(Effect.mapError(billingOperationError)),
  });
  return {
    store,
    transitionStore: {
      ...store,
      confirm: Effect.fnUntraced(function* (...args: Parameters<typeof store.confirm>) {
        clearedObservation = undefined;
        yield* store.confirm(...args);
        // Advance only from this clearance's checked transaction after acceptance.
        // Never reprepare from a later read while retaining earlier provider evidence.
        if (clearedObservation) observation = clearedObservation;
      }),
    },
    checkObservation: (tx: JazzTransaction) =>
      checkAssignmentObservation(tx, options.tables, observation),
  };
}
