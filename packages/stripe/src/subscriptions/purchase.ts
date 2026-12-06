import { DateTime, Effect, Equal, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import { CustomerError } from "synza/customer";
import { publicBillingError, SynzaError } from "synza/error";
import {
  derivePurchase,
  decodeCapturedPurchaseTransition,
  type PurchaseAssignmentFacts,
  type PurchaseCoreTables,
  type PurchaseRow,
  type PurchaseOperationFacts,
  type PurchaseVersion,
} from "synza/subscription";

import type {
  SynzaStripeSubscription,
  SynzaStripeSubscriptionInsert,
  SynzaStripeCustomer,
  SynzaStripeCustomerInsert,
} from "#jazz/managed-app/jazz.generated.ts";

export const operationMetadataKey = "synza_operation_id";
export const versionMetadataKey = "synza_plan_version_id";
export const requestMetadataKey = "synza_request_id";
export const productMetadataKey = "synza_product_id";
export const paidTransitionError = (message: string) =>
  new SynzaError({ code: "OUTCOME_UNKNOWN", message });

export type CorePurchase = PurchaseRow;
export type PurchaseReaderTables = PurchaseCoreTables & {
  readonly synza_stripe_subscription: TableProxy<
    SynzaStripeSubscription,
    SynzaStripeSubscriptionInsert
  > & {
    where(filter: { purchaseId: string | { in: string[] } }): QueryBuilder<SynzaStripeSubscription>;
  };
  readonly synza_stripe_customer: TableProxy<SynzaStripeCustomer, SynzaStripeCustomerInsert> & {
    where(
      filter: { customerId: string } | { stripeCustomerId: string },
    ): QueryBuilder<SynzaStripeCustomer>;
  };
};
export type PurchaseOwnership = Omit<SynzaStripeSubscription, "id"> &
  CorePurchase & {
    readonly stripeId: string;
    readonly sourceSubscriptionId: string | null;
    readonly accountId: string | null;
    readonly livemode: boolean | null;
    readonly stripeCustomerId: string | null;
  };
export type PurchaseOperation = PurchaseOwnership & PurchaseOperationFacts;

/** Provider verification uses Stripe seconds; storage uses native timestamps. */
export type PreparedSource = {
  readonly operationId: string;
  readonly itemId: string;
  readonly priceId: string;
  readonly invoiceId?: string | undefined;
  readonly periodStartsAt: number;
  readonly boundary: number;
  readonly billingCycleAnchor: number;
};
export type AppliedTerms = {
  readonly subscriptionItemId: string;
  readonly priceId: string;
};
export type ItemPeriod = {
  readonly subscriptionItemId: string;
  readonly periodStartAt: string;
  readonly periodEndAt: string;
};
export type AppliedColumns = Readonly<Pick<SynzaStripeSubscription, "appliedSubscriptionItemId">>;
export type PeriodColumns = Readonly<
  Pick<SynzaStripeSubscription, "currentPeriodStartAt" | "currentPeriodEndAt">
>;
export type PreparedSourceColumns = Pick<
  SynzaStripeSubscription,
  | "preparedSourceInvoiceId"
  | "preparedSourcePeriodStartsAt"
  | "preparedSourcePeriodEndsAt"
  | "preparedSourceBillingCycleAnchorAt"
>;
type PreparedPeriod = Omit<PreparedSource, "operationId" | "itemId" | "priceId">;
const invalidSourceFact = () => new Error("Subscription facts are incomplete or invalid.");
const nonempty = Schema.is(Schema.NonEmptyString);

/** Stripe seconds must survive Date conversion without rounding or truncation. */
export function stripeSeconds(date: Date): number {
  const seconds = date instanceof Date ? date.getTime() / 1000 : NaN;
  if (!Number.isSafeInteger(seconds) || seconds < 0) throw invalidSourceFact();
  return seconds;
}
export function stripeDate(seconds: number): Date {
  const date = new Date(seconds * 1000);
  if (stripeSeconds(date) !== seconds) throw invalidSourceFact();
  return date;
}
export function readAppliedItem(
  row: AppliedColumns,
  required: true,
): { subscriptionItemId: string };
export function readAppliedItem(
  row: AppliedColumns,
  required?: false,
): { subscriptionItemId: string } | null;
export function readAppliedItem(row: AppliedColumns, required = false) {
  if (row.appliedSubscriptionItemId === null) {
    if (required) throw invalidSourceFact();
    return null;
  }
  if (!nonempty(row.appliedSubscriptionItemId)) throw invalidSourceFact();
  return { subscriptionItemId: row.appliedSubscriptionItemId };
}
export function readObservedPeriod(row: AppliedColumns & PeriodColumns) {
  const applied = readAppliedItem(row);
  if (row.currentPeriodStartAt === null && row.currentPeriodEndAt === null) return null;
  if (
    !applied ||
    !(row.currentPeriodStartAt instanceof Date) ||
    !(row.currentPeriodEndAt instanceof Date) ||
    stripeSeconds(row.currentPeriodStartAt) >= stripeSeconds(row.currentPeriodEndAt)
  )
    throw invalidSourceFact();
  return { periodStartAt: row.currentPeriodStartAt, periodEndAt: row.currentPeriodEndAt };
}

// @lat: [[stripeSchema#Stripe tables#Retained request context]]
// Provider verification consumes exact seconds, never a second persisted model.
export function readPreparedSource(row: PreparedSourceColumns, required: true): PreparedPeriod;
export function readPreparedSource(
  row: PreparedSourceColumns,
  required?: false,
): PreparedPeriod | undefined;
export function readPreparedSource(
  row: PreparedSourceColumns,
  required = false,
): PreparedPeriod | undefined {
  const fields = [
    row.preparedSourceInvoiceId,
    row.preparedSourcePeriodStartsAt,
    row.preparedSourcePeriodEndsAt,
    row.preparedSourceBillingCycleAnchorAt,
  ];
  if (fields.every((value) => value === null)) {
    if (required) throw invalidSourceFact();
    return undefined;
  }
  if (
    (row.preparedSourceInvoiceId !== null && !nonempty(row.preparedSourceInvoiceId)) ||
    !(row.preparedSourcePeriodStartsAt instanceof Date) ||
    !(row.preparedSourcePeriodEndsAt instanceof Date) ||
    !(row.preparedSourceBillingCycleAnchorAt instanceof Date)
  )
    throw invalidSourceFact();
  const periodStartsAt = stripeSeconds(row.preparedSourcePeriodStartsAt);
  const boundary = stripeSeconds(row.preparedSourcePeriodEndsAt);
  const billingCycleAnchor = stripeSeconds(row.preparedSourceBillingCycleAnchorAt);
  if (periodStartsAt >= boundary || billingCycleAnchor > periodStartsAt) throw invalidSourceFact();
  return {
    ...(row.preparedSourceInvoiceId === null ? {} : { invoiceId: row.preparedSourceInvoiceId }),
    periodStartsAt,
    boundary,
    billingCycleAnchor,
  };
}

// @lat: [[purchases#Identity and captured intent]]
// Legacy execution evidence permits verification, not a newly interpreted update.
export const readUpgradeAction = Effect.fnUntraced(function* (operation: PurchaseOwnership) {
  const base = yield* readPurchaseActionIdentity(operation);
  if (!base || operation.pendingKind !== "upgrade") return undefined;
  return yield* Effect.try({
    try: () => {
      const source = readPreparedSource(operation, true);
      const prorationDate = Math.floor(base.firstAttemptAt.getTime() / 1000);
      if (
        !operation.accountId ||
        operation.livemode === null ||
        !source.invoiceId ||
        !Number.isSafeInteger(prorationDate) ||
        prorationDate < source.periodStartsAt ||
        prorationDate >= source.boundary
      )
        throw incompletePurchaseEvidenceError();
      return { ...base, step: "upgrade" as const };
    },
    catch: incompletePurchaseEvidenceError,
  });
});

export const readPaidPurchaseTransition = Effect.fnUntraced(function* (
  operation: PurchaseOperation,
  source: PurchaseVersion,
  target: PurchaseVersion,
) {
  const action = yield* readUpgradeAction(operation);
  yield* checkOperationCorrelation(operation);
  const kind = decodeCapturedPurchaseTransition(
    source,
    target,
    operation.requestedTransition === "resume",
    operation.replacementTiming,
  );
  return { kind, action };
});

// @lat: [[purchases#Identity and captured intent]]
// All execution and recovery boundaries interpret scheduled intent the same way.
export function isCapturedSchedule(
  operation: Pick<
    PurchaseOperation,
    "replacementTiming" | "upgradeInvoiceId" | "preparedSourceInvoiceId" | "pendingKind"
  >,
  source: PurchaseVersion,
  target: PurchaseVersion,
) {
  return (
    decodeCapturedPurchaseTransition(source, target, false, operation.replacementTiming) ===
      "schedule" &&
    operation.upgradeInvoiceId === null &&
    operation.preparedSourceInvoiceId === null &&
    operation.pendingKind !== "upgrade" &&
    operation.pendingKind !== "configureCardCollection"
  );
}

const invalid = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Purchase ownership is missing or ambiguous.",
  });

// @lat: [[stripeSchema#Stripe tables#Retained request context]]
// Validate native action groups, not a second request model.
function assertPendingAction(row: SynzaStripeSubscription) {
  let valid: boolean;
  switch (row.pendingKind) {
    case "releaseSchedule":
      valid = Schema.is(Schema.NonEmptyString)(row.pendingTargetId);
      break;
    case "updateSchedule":
      valid = Schema.is(Schema.JsonObject)(row.pendingSourcePhase);
      break;
    case "clearCancellation":
    case "upgrade":
    case "configureCardCollection":
    case "createSchedule":
    case "cancelAtPeriodEnd":
    case null:
      valid = true;
      break;
    default:
      valid = false;
  }
  if (
    !valid ||
    (row.pendingKind !== "releaseSchedule" && row.pendingTargetId !== null) ||
    (row.pendingKind !== "updateSchedule" && row.pendingSourcePhase !== null)
  )
    throw new SynzaError({
      code: "OUTCOME_UNKNOWN",
      message: "Pending purchase inputs are invalid.",
    });
}

const readPurchaseExtensions = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseReaderTables,
  purchases: readonly CorePurchase[],
) {
  const byPurchaseId = new Map<string, SynzaStripeSubscription>();
  if (purchases.length === 0) return byPurchaseId;
  const extensions = yield* tx.all(
    tables.synza_stripe_subscription.where({
      purchaseId: { in: purchases.map((row) => row.id) },
    }),
  );
  for (const extension of extensions) {
    if (byPurchaseId.has(extension.purchaseId)) return yield* Effect.fail(invalid());
    byPurchaseId.set(extension.purchaseId, extension);
  }
  return byPurchaseId;
});

// An accepted creator is not a resume receipt. Never hide competing creators.
export const acceptedCreators = <Row extends CorePurchase>(
  rows: readonly Row[],
  assignmentId: string,
) =>
  rows.filter(
    (row) =>
      row.outcome === "accepted" &&
      row.resultAssignmentId === assignmentId &&
      row.sourceAssignmentId !== assignmentId,
  );

export const readAcceptedCreators = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseReaderTables,
  customerId: string,
  assignmentIds: string[],
) {
  if (assignmentIds.length === 0) return [];
  const candidates = yield* tx.all(
    tables.synza_purchases.where({ resultAssignmentId: { in: assignmentIds } }),
  );
  if (candidates.some((row) => row.customerId !== customerId)) return yield* Effect.fail(invalid());
  const creators: CorePurchase[] = [];
  for (const id of new Set(assignmentIds)) {
    const owners = acceptedCreators(candidates, id);
    if (owners.length > 1) return yield* Effect.fail(invalid());
    creators.push(...owners);
  }
  const extensions = yield* readPurchaseExtensions(tx, tables, candidates);
  const missing = creators.filter((row) => !extensions.has(row.id));
  if (missing.length > 0) {
    const versions = yield* tx.all(
      tables.synza_products.where({ id: { in: missing.map((row) => row.planVersionId) } }),
    );
    if (
      missing.some(
        (row) => versions.find((version) => version.id === row.planVersionId)?.amountMinor !== null,
      )
    )
      return yield* Effect.fail(invalid());
  }
  return creators.flatMap((purchase) => {
    const extension = extensions.get(purchase.id);
    return extension ? [{ ...extension, ...purchase, stripeId: extension.id }] : [];
  });
});

// @lat: [[purchases#Reentry and replay]]
// Request correlation does not rebuild commercial terms.
export const readPurchaseOwnershipState = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseReaderTables,
  filter:
    | { readonly id: string }
    | { readonly customerId: string }
    | { readonly resultAssignmentId: string },
) {
  const selected = yield* tx.all(tables.synza_purchases.where(filter));
  if (selected.length === 0) return { operations: [], sourceOwners: [], association: undefined };
  const customerId = selected[0]!.customerId;
  if (selected.some((row) => row.customerId !== customerId)) return yield* Effect.fail(invalid());
  for (const purchase of selected)
    if (
      purchase.outcome === "accepted" &&
      purchase.resultAssignmentId !== null &&
      acceptedCreators(selected, purchase.resultAssignmentId).length > 1
    )
      return yield* Effect.fail(invalid());
  const associations = yield* tx.all(tables.synza_stripe_customer.where({ customerId }));
  if (associations.length > 1) return yield* Effect.fail(invalid());
  const association = associations[0];
  if (association?.stripeCustomerId) {
    const owners = yield* tx.all(
      tables.synza_stripe_customer.where({ stripeCustomerId: association.stripeCustomerId }),
    );
    if (owners.length !== 1 || owners[0]?.id !== association.id)
      return yield* Effect.fail(invalid());
  }
  const sourceIds = [
    ...new Set(selected.flatMap((row) => (row.sourceAssignmentId ? [row.sourceAssignmentId] : []))),
  ];
  const sources = sourceIds.length
    ? yield* tx.all(tables.synza_purchases.where({ resultAssignmentId: { in: sourceIds } }))
    : [];
  if (sources.some((row) => row.customerId !== customerId)) return yield* Effect.fail(invalid());
  const ancestorIds = [
    ...new Set(
      sources.flatMap((row) =>
        row.sourceAssignmentId && !sourceIds.includes(row.sourceAssignmentId)
          ? [row.sourceAssignmentId]
          : [],
      ),
    ),
  ];
  const ancestors = ancestorIds.length
    ? yield* tx.all(tables.synza_purchases.where({ resultAssignmentId: { in: ancestorIds } }))
    : [];
  if (ancestors.some((row) => row.customerId !== customerId)) return yield* Effect.fail(invalid());
  const purchases = [
    ...new Map([...selected, ...sources, ...ancestors].map((row) => [row.id, row])).values(),
  ];
  const extensions = yield* readPurchaseExtensions(tx, tables, purchases);
  const missing = selected.filter((purchase) => !extensions.has(purchase.id));
  if (missing.length > 0) {
    const versions = yield* tx.all(
      tables.synza_products.where({
        id: { in: missing.map((purchase) => purchase.planVersionId) },
      }),
    );
    if (
      missing.some(
        (purchase) =>
          versions.find((version) => version.id === purchase.planVersionId)?.amountMinor !== null,
      )
    )
      return yield* Effect.fail(invalid());
  }
  const result: PurchaseOwnership[] = [];
  for (const purchase of selected) {
    const extension = extensions.get(purchase.id);
    if (!extension) continue;
    yield* Effect.try({
      try: () => assertPendingAction(extension),
      catch: (error) => (error instanceof SynzaError ? error : invalid()),
    });
    const creators = purchase.sourceAssignmentId
      ? acceptedCreators(sources, purchase.sourceAssignmentId)
      : [];
    if (creators.length > 1) return yield* Effect.fail(invalid());
    result.push({
      ...extension,
      ...purchase,
      stripeId: extension.id,
      sourceSubscriptionId: creators[0]
        ? (extensions.get(creators[0].id)?.subscriptionId ?? null)
        : null,
      accountId: association?.accountId ?? null,
      livemode: association?.livemode ?? null,
      stripeCustomerId: association?.stripeCustomerId ?? null,
    });
  }
  const sourceOwners: PurchaseOwnership[] = [];
  for (const purchase of sources) {
    const extension = extensions.get(purchase.id);
    if (!extension) continue;
    const creators = purchase.sourceAssignmentId
      ? acceptedCreators(purchases, purchase.sourceAssignmentId)
      : [];
    if (creators.length > 1) return yield* Effect.fail(invalid());
    sourceOwners.push({
      ...extension,
      ...purchase,
      stripeId: extension.id,
      sourceSubscriptionId: creators[0]
        ? (extensions.get(creators[0].id)?.subscriptionId ?? null)
        : null,
      accountId: association?.accountId ?? null,
      livemode: association?.livemode ?? null,
      stripeCustomerId: association?.stripeCustomerId ?? null,
    });
  }
  return { operations: result, sourceOwners, association };
});

export const readPurchaseOwnership = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseReaderTables,
  filter: Parameters<typeof readPurchaseOwnershipState>[2],
) {
  return (yield* readPurchaseOwnershipState(tx, tables, filter)).operations;
});

export const readPurchaseState = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseReaderTables,
  filter:
    | { readonly customerId: string }
    | { readonly id: string }
    | { readonly resultAssignmentId: string },
) {
  const selected = yield* tx.all(tables.synza_purchases.where(filter));
  const customerId = "customerId" in filter ? filter.customerId : selected[0]?.customerId;
  if (!customerId)
    return {
      operations: [],
      assignments: [],
      versions: [],
      sourceOwners: [],
      association: undefined,
    };
  if (selected.some((row) => row.customerId !== customerId)) return yield* Effect.fail(invalid());
  // An absent extension cannot hide a competing core creator.
  for (const purchase of selected)
    if (
      purchase.outcome === "accepted" &&
      purchase.resultAssignmentId !== null &&
      acceptedCreators(selected, purchase.resultAssignmentId).length > 1
    )
      return yield* Effect.fail(invalid());
  const associations = yield* tx.all(tables.synza_stripe_customer.where({ customerId }));
  const sourceIds = [
    ...new Set(selected.flatMap((row) => (row.sourceAssignmentId ? [row.sourceAssignmentId] : []))),
  ];
  const assignments = yield* tx.all(tables.synza_subscriptions.where({ customerId }));
  const sourceCreators =
    sourceIds.length === 0
      ? []
      : yield* tx.all(tables.synza_purchases.where({ resultAssignmentId: { in: sourceIds } }));
  if (sourceCreators.some((row) => row.customerId !== customerId))
    return yield* Effect.fail(invalid());
  const ancestorIds = [
    ...new Set(
      sourceCreators.flatMap((row) =>
        row.sourceAssignmentId && !sourceIds.includes(row.sourceAssignmentId)
          ? [row.sourceAssignmentId]
          : [],
      ),
    ),
  ];
  const ancestorCreators = ancestorIds.length
    ? yield* tx.all(tables.synza_purchases.where({ resultAssignmentId: { in: ancestorIds } }))
    : [];
  if (ancestorCreators.some((row) => row.customerId !== customerId))
    return yield* Effect.fail(invalid());
  const purchases = [
    ...new Map(
      [...selected, ...sourceCreators, ...ancestorCreators].map((row) => [row.id, row]),
    ).values(),
  ];
  const versionIds = [
    ...new Set([
      ...purchases.map((row) => row.planVersionId),
      ...assignments.map((row) => row.planVersionId),
    ]),
  ];
  const versions =
    versionIds.length === 0
      ? []
      : yield* tx.all(tables.synza_products.where({ id: { in: versionIds } }));
  const extensionsByPurchaseId = yield* readPurchaseExtensions(tx, tables, purchases);
  if (associations.length > 1) return yield* Effect.fail(invalid());
  const association = associations[0];
  if (association?.stripeCustomerId) {
    const owners = yield* tx.all(
      tables.synza_stripe_customer.where({ stripeCustomerId: association.stripeCustomerId }),
    );
    if (owners.length !== 1 || owners[0]?.id !== association.id)
      return yield* Effect.fail(invalid());
  }
  const assignmentsById = new Map(assignments.map((row) => [row.id, row]));
  const versionsById = new Map(versions.map((row) => [row.id, row]));
  const operations = yield* Effect.forEach(
    selected,
    Effect.fnUntraced(function* (purchase) {
      const extension = extensionsByPurchaseId.get(purchase.id);
      const target = versionsById.get(purchase.planVersionId);
      if (!extension) {
        if (!target || target.amountMinor !== null) return yield* Effect.fail(invalid());
        return undefined;
      }
      yield* Effect.try({
        try: () => assertPendingAction(extension),
        catch: (error) => (error instanceof SynzaError ? error : invalid()),
      });
      const source = purchase.sourceAssignmentId
        ? assignmentsById.get(purchase.sourceAssignmentId)
        : undefined;
      if (purchase.sourceAssignmentId !== null && !source) return yield* Effect.fail(invalid());
      const sourceVersion = source ? versionsById.get(source.planVersionId) : undefined;
      const facts = yield* Effect.try({
        try: () =>
          derivePurchase(
            purchase,
            target ? [target] : [],
            source ? [source] : [],
            sourceVersion ? [sourceVersion] : [],
          ),
        catch: invalid,
      });
      let sourceSubscriptionId: string | null = null;
      if (source) {
        const sourceVersion = versionsById.get(source.planVersionId);
        if (!sourceVersion) return yield* Effect.fail(invalid());
        if (sourceVersion.amountMinor !== null) {
          const creators = acceptedCreators(sourceCreators, source.id);
          const creator = creators[0];
          if (
            creators.length !== 1 ||
            !creator ||
            creator.customerId !== purchase.customerId ||
            creator.planVersionId !== source.planVersionId
          )
            return yield* Effect.fail(invalid());
          sourceSubscriptionId = extensionsByPurchaseId.get(creator.id)?.subscriptionId ?? null;
          if (!sourceSubscriptionId) return yield* Effect.fail(invalid());
        }
      }
      return {
        ...extension,
        ...facts,
        requestKey: purchase.requestKey,
        stripeId: extension.id,
        terminalReason: purchase.terminalReason,
        sourceSubscriptionId,
        accountId: association?.accountId ?? null,
        livemode: association?.livemode ?? null,
        stripeCustomerId: association?.stripeCustomerId ?? null,
      } satisfies PurchaseOperation;
    }),
  ).pipe(Effect.map((rows) => rows.filter((row) => row !== undefined)));
  // Source ownership needs identity and applied-item evidence, not a commercial
  // read of every unrelated purchase on this Customer.
  const sourceOwners: PurchaseOwnership[] = [];
  for (const purchase of sourceCreators) {
    const extension = extensionsByPurchaseId.get(purchase.id);
    if (!extension) continue;
    const creators = purchase.sourceAssignmentId
      ? acceptedCreators(purchases, purchase.sourceAssignmentId)
      : [];
    if (creators.length > 1) return yield* Effect.fail(invalid());
    sourceOwners.push({
      ...extension,
      ...purchase,
      stripeId: extension.id,
      sourceSubscriptionId: creators[0]
        ? (extensionsByPurchaseId.get(creators[0].id)?.subscriptionId ?? null)
        : null,
      accountId: association?.accountId ?? null,
      livemode: association?.livemode ?? null,
      stripeCustomerId: association?.stripeCustomerId ?? null,
    });
  }
  return { operations, assignments, versions, sourceOwners, association };
}, Effect.mapError(publicBillingError));

export const readPurchaseOperations = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseReaderTables,
  filter: Parameters<typeof readPurchaseState>[2],
) {
  return (yield* readPurchaseState(tx, tables, filter)).operations;
});

// Incoming operations share native ownership, not execution precedence.
export const readIncomingPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  operationId: string,
) {
  const identity = yield* readPurchaseOwnershipState(tx, tables, { id: operationId });
  const original = identity.operations[0];
  if (identity.operations.length !== 1 || !original)
    return yield* Effect.fail(incompletePurchaseEvidenceError());
  const action = yield* readPurchaseActionIdentity(original);
  yield* checkOperationCorrelation(original, action);
  return {
    original,
    action,
    sourceOwners: identity.sourceOwners,
    association: identity.association,
  };
});

export const readAssignmentEvidenceFacts = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  identity: Effect.Success<ReturnType<typeof readIncomingPurchase>>,
) {
  const customerId = identity.original.customerId;
  const customers = yield* tx.all(tables.synza_customers.where({ id: customerId }));
  if (customers.length !== 1 || !customers[0])
    return yield* Effect.fail(incompletePurchaseEvidenceError());
  const assignments = yield* tx.all(tables.synza_subscriptions.where({ customerId }));
  const versionIds = [
    ...new Set([
      identity.original.planVersionId,
      ...identity.sourceOwners.map((row) => row.planVersionId),
      ...assignments
        .filter(
          (row) =>
            row.id === identity.original.sourceAssignmentId ||
            row.id === identity.original.resultAssignmentId,
        )
        .map((row) => row.planVersionId),
    ]),
  ];
  return {
    ...identity,
    customer: customers[0],
    assignments,
    versions: yield* tx.all(tables.synza_products.where({ id: { in: versionIds } })),
    mappings: yield* tx.all(
      tables.synza_stripe_product.where({ planVersionId: { in: versionIds } }),
    ),
  };
});

export function subscriptionObservationFence(row: Omit<PurchaseOwnership, "sourceSubscriptionId">) {
  return {
    outcome: row.outcome,
    subscriptionId: row.subscriptionId,
    checkoutSessionId: row.checkoutSessionId,
    originalScheduleId: row.originalScheduleId,
    terminalReason: row.terminalReason,
    observationRevision: row.observationRevision,
    status: row.status,
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    subscriptionScheduleId: row.subscriptionScheduleId,
    appliedSubscriptionItemId: row.appliedSubscriptionItemId,
    pendingKind: row.pendingKind,
    pendingFirstAttemptAt: row.pendingFirstAttemptAt,
    pendingTargetId: row.pendingTargetId,
    pendingSourcePhase: row.pendingSourcePhase,
    clearancePhase: row.clearancePhase,
    scheduleCreated: row.scheduleCreated,
    scheduleUpdated: row.scheduleUpdated,
    upgradeInvoiceId: row.upgradeInvoiceId,
    sourceCancellationConfirmed: row.sourceCancellationConfirmed,
    preparedSourceInvoiceId: row.preparedSourceInvoiceId,
    preparedSourcePeriodStartsAt: row.preparedSourcePeriodStartsAt,
    preparedSourcePeriodEndsAt: row.preparedSourcePeriodEndsAt,
    preparedSourceBillingCycleAnchorAt: row.preparedSourceBillingCycleAnchorAt,
  };
}

export const clearPurchaseAction = {
  pendingFirstAttemptAt: null,
  pendingKind: null,
  pendingTargetId: null,
  pendingSourcePhase: null,
} as const;

// @lat: [[subscriptions#Purchase occupancy]]
// An unresolved request occupies its captured version independently of core outcome.
export const occupiedPlanVersions = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseReaderTables,
  customerId: string,
) {
  const rows = yield* readPurchaseOperations(tx, tables, { customerId }).pipe(
    Effect.mapError(
      () =>
        new CustomerError({
          code: "OUTCOME_UNKNOWN",
          message: "Original purchase evidence is invalid.",
        }),
    ),
  );
  const versions: string[] = [];
  for (const row of rows) {
    const request = yield* Effect.try({
      try: () => readPurchaseRequest(row),
      catch: () =>
        new CustomerError({
          code: "OUTCOME_UNKNOWN",
          message: "Original purchase action evidence is invalid.",
        }),
    });
    if (request !== undefined) versions.push(row.planVersionId);
  }
  return versions;
});
type PendingInputs = Pick<
  PurchaseOperation,
  "pendingKind" | "pendingTargetId" | "pendingSourcePhase"
>;
export const samePendingInputs = (left: PendingInputs, right: PendingInputs) =>
  left.pendingKind === right.pendingKind &&
  left.pendingTargetId === right.pendingTargetId &&
  Equal.equals(left.pendingSourcePhase, right.pendingSourcePhase);
const uuid = Schema.is(Schema.String.check(Schema.isUUID()));
export function purchaseActionRequestId(
  operation: Pick<PurchaseOperation, "id">,
  kind: NonNullable<PurchaseOperation["pendingKind"]> | "create",
) {
  if (!uuid(operation.id)) throw incompletePurchaseEvidenceError();
  return `synza:purchase:v1:${operation.id.toLowerCase()}:${kind}`;
}
export function readPurchaseRequest(
  row: Pick<PurchaseOperation, "id" | "pendingKind" | "pendingFirstAttemptAt">,
) {
  if (row.pendingKind === null) {
    if (row.pendingFirstAttemptAt !== null) throw incompletePurchaseEvidenceError();
    return undefined;
  }
  if (
    !(row.pendingFirstAttemptAt instanceof Date) ||
    !Number.isFinite(row.pendingFirstAttemptAt.getTime())
  )
    throw incompletePurchaseEvidenceError();
  return {
    requestId: purchaseActionRequestId(row, row.pendingKind),
    firstAttemptAt: row.pendingFirstAttemptAt,
  };
}
const phases = ["scheduleReleased", "cancellationCleared", "cardCollectionConfigured"] as const;
export type PaidClearancePhase = (typeof phases)[number];
export const clearanceReached = (
  operation: Pick<PurchaseOperation, "clearancePhase">,
  phase: PaidClearancePhase,
) =>
  operation.clearancePhase !== null &&
  phases.indexOf(operation.clearancePhase) >= phases.indexOf(phase);
export const readPurchaseActionIdentity = (operation: PurchaseOwnership) =>
  Effect.try({
    try: () => {
      const base = readPurchaseRequest(operation);
      if (!base) {
        const leftover = Object.keys(clearPurchaseAction).find(
          (key) => operation[key as keyof typeof clearPurchaseAction] !== null,
        );
        if (leftover)
          throw new SynzaError({
            code: "OUTCOME_UNKNOWN",
            message: `An empty purchase request retains ${leftover}.`,
          });
        return undefined;
      }
      const kind = operation.pendingKind;
      if (!kind || !operation.accountId || operation.livemode === null)
        throw incompletePurchaseEvidenceError();
      const step = kind;
      const observedResourceId =
        kind === "upgrade"
          ? (operation.upgradeInvoiceId ?? undefined)
          : kind === "createSchedule" && operation.scheduleCreated
            ? (operation.originalScheduleId ?? undefined)
            : kind === "updateSchedule" && operation.scheduleUpdated
              ? (operation.originalScheduleId ?? undefined)
              : kind === "cancelAtPeriodEnd" && operation.sourceCancellationConfirmed
                ? (operation.sourceSubscriptionId ?? undefined)
                : undefined;
      return {
        ...base,
        step,
        accountId: operation.accountId,
        livemode: operation.livemode,
        targetResourceId:
          kind === "createSchedule"
            ? undefined
            : kind === "updateSchedule"
              ? (operation.originalScheduleId ?? undefined)
              : kind === "releaseSchedule"
                ? (operation.pendingTargetId ?? undefined)
                : (operation.sourceSubscriptionId ?? undefined),
        observedResourceId,
      };
    },
    catch: (error) => (error instanceof SynzaError ? error : incompletePurchaseEvidenceError()),
  });
export type PurchaseActionIdentity = NonNullable<
  Effect.Success<ReturnType<typeof readPurchaseActionIdentity>>
>;

export const samePurchaseAction = (left: PurchaseActionIdentity, right: PurchaseActionIdentity) =>
  left.requestId === right.requestId &&
  left.step === right.step &&
  left.accountId === right.accountId &&
  left.livemode === right.livemode &&
  left.firstAttemptAt.getTime() === right.firstAttemptAt.getTime() &&
  left.targetResourceId === right.targetResourceId;

// Identity-only reads remain usable after commercial mappings become unavailable.
export const readPurchaseActionOwner = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  operationId: string,
) {
  const rows = yield* readPurchaseOwnership(tx, tables, { id: operationId });
  const operation = rows[0];
  if (rows.length !== 1 || !operation) return yield* Effect.fail(incompletePurchaseEvidenceError());
  const customers = yield* tx.all(tables.synza_customers.where({ id: operation.customerId }));
  const customer = customers[0];
  if (customers.length !== 1 || !customer)
    return yield* Effect.fail(incompletePurchaseEvidenceError());
  const request = yield* readPurchaseActionIdentity(operation);
  yield* checkOperationCorrelation(operation);
  return { operation, customer, request };
});

export const readOpenPurchaseAction = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  operationId: string,
) {
  const state = yield* readPurchaseActionOwner(tx, tables, operationId);
  if (state.operation.outcome !== "unresolved")
    return yield* Effect.fail(incompletePurchaseEvidenceError());
  if (state.customer.removalId !== null)
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Customer removal is in progress." }),
    );
  return state;
});

// Operations validate their own preparation and select native inputs before staging.
export const stagePurchaseAction = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  operation: PurchaseOwnership,
  inputs: Pick<PurchaseOwnership, "pendingKind" | "pendingTargetId" | "pendingSourcePhase">,
) {
  if (operation.pendingKind !== null) return yield* Effect.fail(incompletePurchaseEvidenceError());
  const fields = {
    ...clearPurchaseAction,
    ...inputs,
    pendingFirstAttemptAt: yield* DateTime.nowAsDate,
  };
  const request = yield* readPurchaseActionIdentity({ ...operation, ...fields });
  if (!request) return yield* Effect.fail(incompletePurchaseEvidenceError());
  yield* tx.update(tables.synza_stripe_subscription, operation.stripeId, fields);
  return request;
});

export const readPurchaseActionResult = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  operationId: string,
  original: PurchaseActionIdentity,
) {
  const state = yield* readOpenPurchaseAction(tx, tables, operationId);
  if (!state.request || !samePurchaseAction(state.request, original))
    return yield* Effect.fail(incompletePurchaseEvidenceError());
  return { ...state, request: state.request };
});

export type OperationCorrelation = Pick<
  PurchaseOperation,
  | "accountId"
  | "livemode"
  | "upgradeInvoiceId"
  | "originalScheduleId"
  | "scheduleCreated"
  | "scheduleUpdated"
  | "sourceCancellationConfirmed"
>;
type CorrelationRequest = Pick<
  PurchaseActionIdentity,
  "requestId" | "step" | "accountId" | "livemode" | "observedResourceId"
>;
export function assertOperationCorrelation(
  operation: OperationCorrelation & Pick<PurchaseOperation, "sourceSubscriptionId">,
  request?: CorrelationRequest,
) {
  if (
    (operation.accountId !== null && !operation.accountId) ||
    (operation.accountId === null) !== (operation.livemode === null) ||
    ((operation.scheduleCreated || operation.scheduleUpdated) && !operation.originalScheduleId) ||
    ((operation.upgradeInvoiceId ||
      operation.originalScheduleId ||
      operation.sourceCancellationConfirmed ||
      request) &&
      !operation.accountId) ||
    ((operation.upgradeInvoiceId ||
      operation.originalScheduleId ||
      operation.sourceCancellationConfirmed) &&
      !operation.sourceSubscriptionId)
  )
    throw incompletePurchaseEvidenceError();
  if (!request) return;
  if (request.accountId !== operation.accountId || request.livemode !== operation.livemode)
    throw incompletePurchaseEvidenceError();
  const result =
    request.step === "upgrade"
      ? ([operation.upgradeInvoiceId !== null, operation.upgradeInvoiceId] as const)
      : request.step === "createSchedule"
        ? ([operation.scheduleCreated, operation.originalScheduleId] as const)
        : request.step === "updateSchedule"
          ? ([operation.scheduleUpdated, operation.originalScheduleId] as const)
          : request.step === "cancelAtPeriodEnd"
            ? ([operation.sourceCancellationConfirmed, operation.sourceSubscriptionId] as const)
            : undefined;
  if (
    result &&
    ((result[0] && request.observedResourceId !== result[1]) ||
      (request.observedResourceId !== undefined &&
        (!result[0] || !result[1] || request.observedResourceId !== result[1])))
  )
    throw incompletePurchaseEvidenceError();
}
export const checkOperationCorrelation = (
  operation: Parameters<typeof assertOperationCorrelation>[0],
  request?: CorrelationRequest,
) =>
  Effect.try({
    try: () => assertOperationCorrelation(operation, request),
    catch: incompletePurchaseEvidenceError,
  });
export function assertOperationScope(
  operation: Parameters<typeof assertOperationCorrelation>[0],
  scope: { readonly accountId: string; readonly livemode: boolean },
) {
  assertOperationCorrelation(operation);
  if (operation.accountId !== scope.accountId || operation.livemode !== scope.livemode)
    throw incompletePurchaseEvidenceError();
}
export function verifiedPaidRequestCorrelation(
  operation: Parameters<typeof assertOperationCorrelation>[0],
  request: CorrelationRequest,
  observedResourceId: string,
): Partial<Omit<OperationCorrelation, "accountId" | "livemode">> {
  assertOperationScope(operation, request);
  if (!request.accountId || !observedResourceId) throw incompletePurchaseEvidenceError();
  const changes: Partial<Omit<OperationCorrelation, "accountId" | "livemode">> =
    request.step === "upgrade"
      ? { upgradeInvoiceId: observedResourceId }
      : request.step === "cancelAtPeriodEnd"
        ? { sourceCancellationConfirmed: true }
        : request.step === "createSchedule"
          ? { originalScheduleId: observedResourceId, scheduleCreated: true }
          : request.step === "updateSchedule"
            ? { originalScheduleId: observedResourceId, scheduleUpdated: true }
            : {};
  if (request.step === "cancelAtPeriodEnd" && operation.sourceSubscriptionId !== observedResourceId)
    throw incompletePurchaseEvidenceError();
  for (const key of Object.keys(changes) as (keyof typeof changes)[])
    if (operation[key] !== null && operation[key] !== false && operation[key] !== changes[key])
      throw incompletePurchaseEvidenceError();
  return changes;
}
export function retireAcceptedAction(
  operation: OperationCorrelation &
    Pick<PurchaseOperation, "sourceSubscriptionId" | "pendingKind" | "outcome" | "terminalReason">,
) {
  assertOperationCorrelation(operation);
  if (!["accepted", "scheduled", "closedWithoutActivation"].includes(operation.outcome)) return {};
  return { ...clearPurchaseAction, clearancePhase: null };
}

export type PurchaseAssignment = PurchaseAssignmentFacts;

type Mapping = {
  id: string;
  planVersionId: string;
  stripeProductId: string | null;
  stripePriceId: string | null;
  mappingVerifiedAt: Date | null;
  publicationScope: string | null;
};

export type PurchaseTables = PurchaseReaderTables & {
  synza_stripe_product: TableProxy<Mapping, unknown> & {
    where(filter: { planVersionId: string | { readonly in: string[] } }): QueryBuilder<Mapping>;
  };
};

export const incompletePurchaseEvidenceError = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Purchase evidence is incomplete.",
  });

// @lat: [[stripeSchema#Stripe tables#Plan version mapping]]
// Expected Price comes from the exact accepted version in its captured scope.
export const readMappedAppliedTerms = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<PurchaseTables, "synza_stripe_product">,
  operation: Pick<
    PurchaseOperation,
    "planVersionId" | "accountId" | "livemode" | "appliedSubscriptionItemId"
  >,
) {
  const item = yield* Effect.try({
    try: () => readAppliedItem(operation, true),
    catch: incompletePurchaseEvidenceError,
  });
  const mappings = yield* tx.all(
    tables.synza_stripe_product.where({ planVersionId: operation.planVersionId }),
  );
  const mapping = mappings[0];
  if (
    !operation.accountId ||
    operation.livemode === null ||
    mappings.length !== 1 ||
    !mapping?.mappingVerifiedAt ||
    !mapping.stripeProductId ||
    !mapping.stripePriceId ||
    mapping.publicationScope !== `${operation.accountId}:${operation.livemode}`
  )
    return yield* Effect.fail(incompletePurchaseEvidenceError());
  return {
    applied: { ...item, priceId: mapping.stripePriceId },
    mapping: { ...mapping, publicationScope: mapping.publicationScope },
  };
});

export const readPurchaseSource = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  operation: PurchaseOwnership,
  loaded?: Pick<
    Effect.Success<ReturnType<typeof readPurchaseState>>,
    "assignments" | "sourceOwners"
  >,
) {
  const facts = loaded ?? {
    assignments: operation.sourceAssignmentId
      ? yield* tx.all(tables.synza_subscriptions.where({ id: operation.sourceAssignmentId }))
      : [],
    sourceOwners: operation.sourceAssignmentId
      ? yield* readPurchaseOwnership(tx, tables, {
          resultAssignmentId: operation.sourceAssignmentId,
        })
      : [],
  };
  const { assignments } = facts;
  const source = assignments.find((row) => row.id === operation.sourceAssignmentId);
  const owners = acceptedCreators(facts.sourceOwners, source?.id ?? "");
  const owner = owners[0];
  if (
    !source ||
    source.customerId !== operation.customerId ||
    !operation.sourceSubscriptionId ||
    owners.length !== 1 ||
    !owner ||
    owner.customerId !== operation.customerId ||
    owner.subscriptionId !== operation.sourceSubscriptionId ||
    owner.planVersionId !== source.planVersionId
  )
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "The accepted source assignment owner is missing or ambiguous.",
      }),
    );
  yield* Effect.try({
    try: () => readPurchaseRequest(owner),
    catch: incompletePurchaseEvidenceError,
  });
  yield* checkOperationCorrelation(owner);
  const { applied, mapping } = yield* readMappedAppliedTerms(tx, tables, owner);
  return { source, owner, applied, mapping };
});
export const readSourceOperation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  customerId: string,
  source: PurchaseAssignmentFacts,
) {
  const rows = yield* readPurchaseOwnership(tx, tables, { resultAssignmentId: source.id });
  if (rows.some((row) => row.customerId !== customerId))
    return yield* Effect.fail(incompletePurchaseEvidenceError());
  const creators = acceptedCreators(rows, source.id);
  if (creators.length > 1) return yield* Effect.fail(incompletePurchaseEvidenceError());
  const operations = creators.filter((row) => row.subscriptionId !== null);
  if (operations.some((row) => row.planVersionId !== source.planVersionId))
    return yield* Effect.fail(incompletePurchaseEvidenceError());
  for (const operation of operations) {
    yield* Effect.try({
      try: () => readPurchaseRequest(operation),
      catch: incompletePurchaseEvidenceError,
    });
    yield* checkOperationCorrelation(operation);
  }
  return operations[0];
});

export function makePurchaseFacts(tables: PurchaseTables) {
  return {
    hasUnresolvedRequests: Effect.fnUntraced(function* (tx: JazzTransaction, operationId: string) {
      const rows = yield* tx.all(
        tables.synza_stripe_subscription.where({ purchaseId: operationId }),
      );
      if (rows.length > 1) return yield* Effect.fail(incompletePurchaseEvidenceError());
      const row = rows[0];
      return (
        row !== undefined &&
        (yield* Effect.try({
          try: () => readPurchaseRequest({ ...row, id: operationId }) !== undefined,
          catch: incompletePurchaseEvidenceError,
        }))
      );
    }, Effect.mapError(publicBillingError)),
    readSource: Effect.fnUntraced(function* (
      tx: JazzTransaction,
      customerId: string,
      source: PurchaseAssignmentFacts,
      reentryOperationId: string | undefined,
    ) {
      const operation = yield* readSourceOperation(tx, tables, customerId, source);
      let futureIntentOwnerId: string | undefined;
      if (
        reentryOperationId !== undefined &&
        operation?.cancelAtPeriodEnd === true &&
        operation.subscriptionScheduleId === null
      ) {
        const rows = yield* readPurchaseOwnership(tx, tables, { id: reentryOperationId });
        const original = rows[0];
        if (original) {
          yield* checkOperationCorrelation(original);
          yield* Effect.try({
            try: () => readPurchaseRequest(original),
            catch: incompletePurchaseEvidenceError,
          });
        }
        const mappings = yield* tx.all(
          tables.synza_stripe_product.where({ planVersionId: source.planVersionId }),
        );
        // @lat: [[subscriptions#Cross-currency replacement]]
        // Only this captured operation's exact retained cancellation candidate
        // can explain observed future work. Unresolved is not verified evidence:
        // provider continuation must independently establish its result.
        if (
          rows.length === 1 &&
          original?.outcome === "unresolved" &&
          original.customerId === customerId &&
          original.sourceAssignmentId === source.id &&
          original.sourceSubscriptionId === operation.subscriptionId &&
          (original.pendingKind === "cancelAtPeriodEnd" ||
            (original.pendingKind === null && original.sourceCancellationConfirmed)) &&
          mappings.length === 1 &&
          mappings[0]?.publicationScope === `${original.accountId}:${original.livemode}`
        )
          futureIntentOwnerId = original.id;
      }
      if (operation?.subscriptionId == null) return { kind: "unbound" as const };
      return {
        kind: "bound" as const,
        future:
          operation.cancelAtPeriodEnd === true || operation.subscriptionScheduleId != null
            ? { kind: "present" as const, ownerId: futureIntentOwnerId }
            : operation.cancelAtPeriodEnd === false && operation.subscriptionScheduleId === null
              ? { kind: "absent" as const }
              : { kind: "unknown" as const },
      };
    }, Effect.mapError(publicBillingError)),
  };
}
