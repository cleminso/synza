import { Effect, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import { billingOperationError, SynzaError } from "synza/error";
import {
  derivePurchase,
  type PurchaseCoreTables,
  type PurchaseRow,
  type PurchaseOperationFacts,
} from "synza/subscription";

import type {
  SynzaStripeSubscription,
  SynzaStripeSubscriptionInsert,
  SynzaStripeCustomer,
  SynzaStripeCustomerInsert,
} from "#jazz/managed-app/jazz.generated.ts";

// @lat: [[stripeSchema#Stripe tables#Retained request context]]
// Validate required and unrelated inputs without rebuilding a second action model.
function assertPendingAction(row: SynzaStripeSubscription) {
  let valid: boolean;
  switch (row.pendingKind) {
    case "checkout":
      valid =
        Schema.is(Schema.NonEmptyString)(row.pendingSuccessUrl) &&
        Schema.is(Schema.NonEmptyString)(row.pendingCancelUrl);
      break;
    case "releaseSchedule":
    case "createSubscription":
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
    (row.pendingKind !== "checkout" &&
      (row.pendingSuccessUrl !== null || row.pendingCancelUrl !== null)) ||
    (row.pendingKind !== "releaseSchedule" &&
      row.pendingKind !== "createSubscription" &&
      row.pendingTargetId !== null) ||
    (row.pendingKind !== "updateSchedule" && row.pendingSourcePhase !== null)
  )
    throw new SynzaError({
      code: "OUTCOME_UNKNOWN",
      message: "Pending purchase inputs are invalid.",
    });
}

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

// Core purchase identity remains the provider metadata identity. The native
// extension identity is separate and is used only for extension writes.
export type PurchaseOwnership = Omit<SynzaStripeSubscription, "id"> &
  CorePurchase & {
    readonly stripeId: string;
    readonly sourceSubscriptionId: string | null;
    readonly accountId: string | null;
    readonly livemode: boolean | null;
  };
export type PurchaseOperation = PurchaseOwnership & PurchaseOperationFacts;

const invalid = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Purchase ownership is missing or ambiguous.",
  });

const readPurchaseExtensions = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseReaderTables,
  purchases: readonly CorePurchase[],
) {
  const byPurchaseId = new Map<string, SynzaStripeSubscription>();
  if (purchases.length === 0) return byPurchaseId;
  const extensions = yield* tx.all(
    tables.synza_stripe_subscription.where({ purchaseId: { in: purchases.map((row) => row.id) } }),
  );
  for (const extension of extensions) {
    if (byPurchaseId.has(extension.purchaseId)) return yield* Effect.fail(invalid());
    byPurchaseId.set(extension.purchaseId, extension);
  }
  return byPurchaseId;
});

// An accepted creator is not a resume receipt. Callers retain their own state
// and provider-identity checks; this selector never hides competing creators.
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
// Replay and sender completion use native identity without rebuilding commercial terms.
export const readPurchaseOwnership = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseReaderTables,
  filter: { readonly id: string },
) {
  const selected = yield* tx.all(tables.synza_purchases.where(filter));
  if (selected.length === 0) return [];
  const customerId = selected[0]!.customerId;
  if (selected.some((row) => row.customerId !== customerId)) return yield* Effect.fail(invalid());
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
  const extensions = yield* readPurchaseExtensions(tx, tables, [
    ...new Map([...selected, ...sources].map((row) => [row.id, row])).values(),
  ]);
  const result: PurchaseOwnership[] = [];
  for (const purchase of selected) {
    const extension = extensions.get(purchase.id);
    if (!extension) continue;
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
    });
  }
  return result;
});

export const readPurchaseOperations = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseReaderTables,
  filter:
    | { readonly customerId: string }
    | { readonly id: string }
    | { readonly resultAssignmentId: string },
) {
  const selected = yield* tx.all(tables.synza_purchases.where(filter));
  const customerId = "customerId" in filter ? filter.customerId : selected[0]?.customerId;
  if (!customerId) return [];
  if (selected.some((row) => row.customerId !== customerId)) return yield* Effect.fail(invalid());
  // @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
  // An absent extension cannot hide a competing core creator.
  for (const purchase of selected) {
    if (
      purchase.outcome === "accepted" &&
      purchase.resultAssignmentId !== null &&
      acceptedCreators(selected, purchase.resultAssignmentId).length > 1
    )
      return yield* Effect.fail(invalid());
  }
  const associations = yield* tx.all(tables.synza_stripe_customer.where({ customerId }));
  const sourceIds = [
    ...new Set(selected.flatMap((row) => (row.sourceAssignmentId ? [row.sourceAssignmentId] : []))),
  ];
  const assignments =
    sourceIds.length === 0
      ? []
      : yield* tx.all(tables.synza_subscriptions.where({ id: { in: sourceIds } }));
  const versionIds = [
    ...new Set([
      ...selected.map((row) => row.planVersionId),
      ...assignments.map((row) => row.planVersionId),
    ]),
  ];
  const versions =
    versionIds.length === 0
      ? []
      : yield* tx.all(tables.synza_products.where({ id: { in: versionIds } }));
  const sourceCreators =
    sourceIds.length === 0
      ? []
      : yield* tx.all(tables.synza_purchases.where({ resultAssignmentId: { in: sourceIds } }));
  const purchases = [
    ...new Map([...selected, ...sourceCreators].map((row) => [row.id, row])).values(),
  ];
  const extensionsByPurchaseId = yield* readPurchaseExtensions(tx, tables, purchases);
  if (associations.length > 1) return yield* Effect.fail(invalid());
  const assignmentsById = new Map(assignments.map((row) => [row.id, row]));
  const versionsById = new Map(versions.map((row) => [row.id, row]));
  return yield* Effect.forEach(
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
        accountId: associations[0]?.accountId ?? null,
        livemode: associations[0]?.livemode ?? null,
      } satisfies PurchaseOperation;
    }),
  ).pipe(Effect.map((rows) => rows.filter((row) => row !== undefined)));
}, Effect.mapError(billingOperationError));
