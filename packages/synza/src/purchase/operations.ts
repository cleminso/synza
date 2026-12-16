/* Coordinate purchase preparation, payment verification and purchase reads. */
import { Effect, Option, Predicate, Redacted } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { approve, approveCheckout } from "#api/destinations.ts";
import type { CheckoutDestinations, Destinations } from "#api/destinations.ts";
import { decodePlansEffect } from "#catalog/declarations.ts";
import type { CatalogProvider } from "#catalog/publication.ts";
import { selectOffer } from "#catalog/selection.ts";
import { AcceptanceUnknown, billingTransaction } from "#jazz/billingTransaction.ts";
import type { SynzaCustomer, SynzaPurchase } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

import { acceptPayment } from "./acceptance.ts";
import type { PaymentEvidence, PaymentState } from "./acceptance.ts";
import * as Errors from "./errors.ts";
import * as Input from "./input.ts";
import { InvalidPurchase, purchaseTerms } from "./terms.ts";
import type { PurchaseTerms } from "./terms.ts";

export interface PurchaseInput<PlanId extends string = string> extends Omit<
  Input.Command,
  "planId"
> {
  readonly planId?: PlanId | undefined;
}
// @lat: [[purchase#Purchase results]]
export type PurchaseResult<Action = { readonly type: string }> = { readonly purchaseId: string } & (
  | { readonly status: "accepted" | "pending"; readonly paymentUrl: null }
  | {
      readonly status: "interaction_required";
      readonly paymentUrl: string;
      readonly requiredAction?: never;
    }
  | {
      readonly status: "interaction_required";
      readonly paymentUrl: null;
      readonly requiredAction: Action;
    }
);
export type PurchaseSummary<Action = { readonly type: string }> = NonNullable<
  Effect.Success<ReturnType<typeof getPurchase<Action, never>>>
>;
export interface PurchaseList extends Effect.Success<ReturnType<typeof listPurchases>> {}

export interface PurchaseProvider<Action, VerifyError, RouteError = VerifyError> {
  readonly selectRoute: (
    owner: SynzaCustomer,
    forceCheckout: boolean,
    destinations: Option.Option<CheckoutDestinations>,
  ) => Effect.Effect<Option.Option<PreparePayment<RouteError>>, RouteError>;
  readonly verify: (
    purchaseId: string,
  ) => Effect.Effect<PaymentEvidence<Action, VerifyError>, VerifyError>;
}

// Prepare in the transaction. Run the returned payment only after acceptance.
type PreparePayment<E> = (
  tx: JazzTransaction,
  terms: PurchaseTerms,
) => Effect.Effect<{ readonly send: Effect.Effect<void, E> }, E>;

type Context<Action, E, RouteError = unknown> = Pick<
  BillingContext,
  "db" | "tables" | "plans" | "currency" | "destinations"
> & {
  readonly provider: {
    readonly catalog: CatalogProvider;
    readonly purchase: PurchaseProvider<Action, E, RouteError>;
  };
};
type Tables = BillingContext["tables"];

// @lat: [[purchase#Buy a Plan]]
export const purchase = Effect.fnUntraced(function* <Action, E, RouteError>(
  ctx: Context<Action, E, RouteError>,
  raw: PurchaseInput,
) {
  const input = yield* Input.readCommand(raw);
  const destinations = yield* approveCheckout(ctx.destinations, input);
  if ("purchaseId" in input) return yield* resumePurchase(ctx, input);
  const { customerId, planId, forceCheckout = false } = input;

  // @lat: [[billingApi#Return destinations]]
  const missingDestinations = () =>
    new Input.InvalidPurchaseInput({ reason: { _tag: "CheckoutDestinations", customerId } });
  if (forceCheckout && Option.isNone(destinations)) return yield* missingDestinations();
  const offer = yield* selectPurchaseOffer(ctx, customerId, planId);
  const selected = yield* ctx.provider.purchase.selectRoute(
    offer.owner,
    forceCheckout,
    destinations,
  );
  const route = yield* Effect.fromOption(selected, missingDestinations);
  const { purchaseId, send } = yield* preparePurchase(ctx, offer, route);

  // Dispatch only after acceptance. Keep the new ID when a failure lacks it.
  return yield* send.pipe(
    Effect.andThen(verifyPurchase(ctx, customerId, purchaseId)),
    Effect.mapError((cause) => withPurchaseId(purchaseId, cause)),
  );
});

const selectPurchaseOffer = Effect.fnUntraced(function* <Action, E>(
  { db, tables, plans, currency, provider }: Context<Action, E>,
  customerId: string,
  planId: string,
) {
  const catalog = yield* decodePlansEffect(plans);
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const owner = yield* customer(tx, tables, customerId);
      const selected = yield* selectOffer(
        tx,
        tables,
        catalog,
        currency,
        planId,
        provider.catalog.mappings,
      );
      const offer = yield* Effect.fromOption(
        selected,
        () => new Errors.PurchaseResourceNotFound({ reason: { _tag: "Plan", planId } }),
      );
      const price = offer.plan.prices?.[0];
      if (price?.interval !== "once")
        return yield* new Input.InvalidPurchaseInput({ reason: { _tag: "OneTimePlan", planId } });
      // @lat: [[catalog#Publish and update Plans#Plan versions]]
      return {
        owner,
        planId,
        planVersionId: offer.planVersionId,
        amount: BigInt(price.amountCents),
      };
    }),
  );
});

// @lat: [[purchase#Buy a Plan]]
const preparePurchase = Effect.fnUntraced(function* <E>(
  { db, tables, currency }: Pick<BillingContext, "db" | "tables" | "currency">,
  { owner, planId, planVersionId, amount }: Effect.Success<ReturnType<typeof selectPurchaseOffer>>,
  preparePayment: PreparePayment<E>,
) {
  const { customerId } = owner;
  // Jazz can lose the verdict after the callback has assigned the purchase ID.
  let attemptedId: string | undefined;
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      attemptedId = undefined;
      const current = yield* customer(tx, tables, customerId);
      if (current.id !== owner.id) return yield* new Errors.ChangedCustomer({ customerId });
      const { id: purchaseId } = yield* tx.insert(tables.synza_purchase, {
        customerId: owner.id,
        planVersionId,
      });
      const terms = {
        purchaseId,
        customerId: owner.id,
        planId,
        planVersionId,
        amount,
        currency,
      };
      const { send } = yield* preparePayment(tx, terms);
      attemptedId = purchaseId;
      return { purchaseId, send };
    }),
  ).pipe(
    Effect.mapError((error) =>
      error instanceof AcceptanceUnknown
        ? new Errors.PreparationUnknown({
            customerId,
            planId,
            purchaseId: attemptedId,
            cause: error.cause,
          })
        : error,
    ),
  );
});

// @lat: [[purchase#Handle uncertain payment]]
const resumePurchase = Effect.fnUntraced(function* <Action, E>(
  ctx: Context<Action, E>,
  key: Input.PurchaseKey,
) {
  const { customerId, purchaseId } = key;
  const row = yield* billingTransaction(ctx.db, (tx) => find(tx, ctx.tables, key));
  const { acceptedAt } = yield* Effect.fromOption(
    row,
    () =>
      new Errors.PurchaseResourceNotFound({
        reason: { _tag: "Purchase", customerId, purchaseId },
      }),
  );
  if (acceptedAt !== null) return accepted(purchaseId);
  return yield* verifyPurchase(ctx, customerId, purchaseId);
});

// @lat: [[purchase#Accept payment]]
const verifyPurchase = Effect.fnUntraced(function* <Action, E>(
  ctx: Context<Action, E>,
  customerId: string,
  purchaseId: string,
) {
  const evidence = yield* ctx.provider.purchase.verify(purchaseId);
  const completed = yield* billingTransaction(ctx.db, (tx) =>
    acceptPayment(tx, ctx.tables, evidence),
  ).pipe(
    Effect.mapError((error) =>
      error instanceof AcceptanceUnknown
        ? new Errors.AcceptanceUnknown({ customerId, purchaseId, cause: error.cause })
        : error,
    ),
  );
  if (completed) return accepted(purchaseId);
  return yield* continuation(ctx.destinations, purchaseId, evidence.state);
});

// @lat: [[purchase#Read purchases]]
export const getPurchase = Effect.fnUntraced(function* <Action, E>(
  ctx: Context<Action, E>,
  raw: Input.PurchaseKey,
) {
  const { db, tables } = ctx;
  const input = yield* Input.readKey(raw);
  const result = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const row = yield* find(tx, tables, input);
      return yield* Effect.transposeOption(
        Option.map(row, (purchase) => summary(tx, tables, purchase)),
      );
    }),
  );
  if (Option.isNone(result)) return null;
  const { acceptedAt } = result.value;
  if (acceptedAt !== null) return { ...result.value, acceptedAt, ...accepted(input.purchaseId) };
  const evidence = yield* ctx.provider.purchase.verify(input.purchaseId);
  yield* billingTransaction(db, (tx) => evidence.reconcile(tx, "validate"));
  const state = yield* continuation(ctx.destinations, evidence.terms.purchaseId, evidence.state);
  return { ...result.value, acceptedAt, ...state };
});

// @lat: [[billingApi#Financial query pagination]]
export const listPurchases = Effect.fnUntraced(function* (
  { db, tables }: Pick<BillingContext, "db" | "tables">,
  raw: Input.PurchasePage,
) {
  const { customerId, limit = 50, offset = 0 } = yield* Input.readPage(raw);
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const owner = yield* customer(tx, tables, customerId);
      const rows = yield* tx.all(
        tables.synza_purchase
          .where({ customerId: owner.id })
          .orderBy("acceptedAt", "desc")
          .orderBy("id", "desc"),
      );
      const settled = rows.filter(
        (row): row is SynzaPurchase & { acceptedAt: Date } => row.acceptedAt !== null,
      );
      const data = yield* Effect.forEach(settled.slice(offset, offset + limit), (row) =>
        Effect.map(summary(tx, tables, row), (value) => ({
          ...value,
          acceptedAt: row.acceptedAt,
          ...accepted(row.id),
        })),
      );
      return {
        data,
        limit,
        offset,
        total: settled.length,
        hasMore: offset + limit < settled.length,
      };
    }),
  );
});

const summary = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  row: SynzaPurchase,
) {
  const { planId, planVersionId, amount, currency } = yield* purchaseTerms(tx, tables, row);
  const features = yield* tx.all(
    tables.synza_plan_feature.where({ planVersionId }).include({ feature: true }),
  );
  const includes = [];
  for (const { featureId, feature, limit } of features) {
    if (!feature)
      return yield* new InvalidPurchase({
        purchaseId: row.id,
        planVersionId,
        reason: { _tag: "MissingFeature", featureId },
      });
    includes.push({ featureId: feature.featureId, limit });
  }
  return { planId, planVersionId, amount, currency, includes, acceptedAt: row.acceptedAt };
});

const customer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  customerId: string,
) {
  const row = yield* tx.one(tables.synza_customer.where({ customerId }));
  return yield* Effect.fromOption(
    row,
    () => new Errors.PurchaseResourceNotFound({ reason: { _tag: "Customer", customerId } }),
  );
});

const find = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  input: Input.PurchaseKey,
) {
  const owner = yield* customer(tx, tables, input.customerId);
  return yield* tx.one(tables.synza_purchase.where({ id: input.purchaseId, customerId: owner.id }));
});

function withPurchaseId<E>(purchaseId: string, cause: E) {
  if (Predicate.hasProperty(cause, "purchaseId") && cause.purchaseId === purchaseId) return cause;
  return new Errors.PurchaseContinuationFailed({ purchaseId, cause: Redacted.make(cause) });
}

const accepted = (purchaseId: string) =>
  ({ purchaseId, status: "accepted", paymentUrl: null }) as const;

// @lat: [[purchase#Purchase results]]
const continuation = Effect.fnUntraced(function* <Action>(
  policy: Destinations,
  purchaseId: string,
  state: PaymentState<Action>,
) {
  if (state.status === "payment_required") return yield* new Errors.PaymentRequired({ purchaseId });
  if (state.status !== "interaction_required")
    return { purchaseId, status: "pending", paymentUrl: null } as const;
  const action = state.continuation;
  if (action._tag === "Checkout") {
    yield* approve(policy, action.successUrl, "successUrl");
    yield* approve(policy, action.cancelUrl, "cancelUrl");
    return { purchaseId, status: state.status, paymentUrl: action.paymentUrl };
  }
  return {
    purchaseId,
    status: state.status,
    paymentUrl: null,
    requiredAction: action.requiredAction,
  };
});
