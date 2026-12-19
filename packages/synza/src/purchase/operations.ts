/* Coordinate purchase preparation, payment verification and purchase reads. */
import { Array, Effect, Option, Predicate, Redacted } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { approve, approveCheckout } from "#api/destinations.ts";
import type { CheckoutDestinations, Destinations } from "#api/destinations.ts";
import { readPage } from "#api/financialPage.ts";
import type { FinancialPage } from "#api/financialPage.ts";
import type { CatalogProvider } from "#catalog/publication.ts";
import { selectOffer } from "#catalog/selection.ts";
import { AcceptanceUnknown, billingTransaction } from "#jazz/billingTransaction.ts";
import type {
  SynzaCustomer,
  SynzaPlanFeature,
  SynzaPurchase,
  SynzaPurchaseInteraction,
} from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

import { acceptPayment } from "./acceptance.ts";
import type { PaymentEvidence, PaymentState } from "./acceptance.ts";
import * as Errors from "./errors.ts";
import * as Input from "./input.ts";
import { InvalidPurchase, purchaseTerms, retainedTerms } from "./terms.ts";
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
export interface PurchaseSummary {
  readonly purchaseId: string;
  readonly requestId?: string;
  readonly planId: string;
  readonly planVersionId: string;
  readonly quantity: bigint;
  readonly unitAmount: bigint;
  readonly amount: bigint;
  readonly currency: PurchaseTerms["currency"];
  readonly includes: readonly { readonly featureId: string; readonly limit: bigint | null }[];
  readonly acceptedAt: Date | null;
}
export interface PurchaseList extends Effect.Success<ReturnType<typeof listPurchases>> {}

// Jazz may retry preparation. Run payment only after the authority accepts the binding.
interface PreparedPayment<Action, E> {
  readonly payment: Effect.Effect<PaymentEvidence<Action, E>, E>;
}

export type PaymentRoute =
  | {
      readonly route: "unavailable";
      readonly customerRef: string;
      readonly methodId?: string | undefined;
    }
  | { readonly route: "direct"; readonly customerRef: string; readonly methodId: string }
  | (CheckoutDestinations & { readonly route: "checkout"; readonly customerRef: string });

type RouteSelection<E> =
  | PaymentRoute
  | { readonly prerequisite: Effect.Effect<PaymentRoute | undefined, E> }
  | undefined;

export interface PurchaseProvider<Action, E> {
  readonly selectRoute: (
    tx: JazzTransaction,
    owner: SynzaCustomer,
    interaction: SynzaPurchaseInteraction,
    destinations: Option.Option<CheckoutDestinations>,
    previous: PaymentRoute | undefined,
  ) => Effect.Effect<RouteSelection<E>, E>;
  readonly bind: (
    tx: JazzTransaction,
    terms: PurchaseTerms,
    priceId: string,
    route: PaymentRoute,
  ) => Effect.Effect<PreparedPayment<Action, E>, E>;
  readonly resume: (
    tx: JazzTransaction,
    terms: PurchaseTerms,
  ) => Effect.Effect<PreparedPayment<Action, E>, E>;
}

type Context<Action, E> = Pick<
  BillingContext,
  "db" | "tables" | "plans" | "currency" | "destinations"
> & {
  readonly provider: {
    readonly catalog: CatalogProvider;
    readonly purchase: PurchaseProvider<Action, E>;
  };
};
type Tables = BillingContext["tables"];

// @lat: [[purchase#Buy a Plan]]
export const purchase = Effect.fnUntraced(function* <Action, E>(
  ctx: Context<Action, E>,
  raw: PurchaseInput,
) {
  const input = yield* Input.readCommand(raw);
  const destinations = yield* approveCheckout(ctx.destinations, input);
  const work = yield* preparePurchase(ctx, input, destinations);
  if (!work.payment) return accepted(work.purchaseId);
  const result = work.payment.pipe(
    Effect.flatMap((evidence) =>
      completePurchase(ctx, input.customerId, evidence, work.inclusions),
    ),
  );
  return yield* "purchaseId" in input
    ? result
    : result.pipe(Effect.mapError((cause) => withPurchaseId(work.purchaseId, cause)));
});

type Command = Effect.Success<ReturnType<typeof Input.readCommand>>;

// @lat: [[purchase#Buy a Plan]]
const preparePurchase = Effect.fnUntraced(function* <Action, E>(
  { db, tables, plans, currency, provider }: Context<Action, E>,
  input: Command,
  destinations: Option.Option<CheckoutDestinations>,
) {
  const { customerId } = input;
  // A retry may observe a replacement Customer or a detached method. Never redirect the call.
  let nativeId: string | undefined;
  let previous: PaymentRoute | undefined;
  let attemptedId: string | undefined;
  const prepare = billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      attemptedId = undefined;
      const owner = yield* customer(tx, tables, customerId);
      nativeId ??= owner.id;
      if (owner.id !== nativeId) return yield* new Errors.ChangedCustomer({ customerId });
      if ("purchaseId" in input) {
        const { purchaseId } = input;
        const row = yield* tx.one(
          tables.synza_purchase.where({ id: purchaseId, customerId: owner.id }),
        );
        if (Option.isNone(row))
          return yield* new Errors.PurchaseResourceNotFound({
            reason: { _tag: "Purchase", customerId, purchaseId },
          });
        return yield* resume(tx, tables, provider.purchase, row.value, input);
      }
      const { planId, requestId, interaction = "interactive" } = input;
      if (requestId) {
        const row = yield* tx.one(tables.synza_purchase.where({ customerId: owner.id, requestId }));
        if (Option.isSome(row))
          return yield* resume(tx, tables, provider.purchase, row.value, input);
      }
      const selected = yield* selectOffer(
        tx,
        tables,
        plans,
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
      // @lat: [[purchase#Grant access or units]]
      const quantity = BigInt(input.quantity ?? 1);
      if (
        (quantity !== 1n && !offer.plan.allowQuantity) ||
        offer.inclusions.some(
          ({ limit }) => limit !== null && limit * quantity > Number.MAX_SAFE_INTEGER,
        )
      )
        return yield* new Input.InvalidPurchaseInput({ reason: { _tag: "Quantity", planId } });
      // @lat: [[billingApi#Return destinations]]
      const missingDestinations = () =>
        new Input.InvalidPurchaseInput({
          reason: { _tag: "CheckoutDestinations", customerId },
        });
      if (interaction === "hosted" && Option.isNone(destinations))
        return yield* missingDestinations();
      const route = yield* provider.purchase.selectRoute(
        tx,
        owner,
        interaction,
        destinations,
        previous,
      );
      if (!route) return yield* missingDestinations();
      if ("prerequisite" in route) return route;
      previous = route;
      const planVersionId = offer.planVersion.id;
      const { id: purchaseId } = yield* tx.insert(tables.synza_purchase, {
        customerId: owner.id,
        requestId: requestId ?? null,
        quantity,
        interaction,
        planVersionId,
      });
      const terms = {
        purchaseId,
        customerId: owner.id,
        planId,
        planVersionId,
        quantity,
        interaction,
        amount: BigInt(price.amountCents) * quantity,
        currency,
      };
      const { payment } = yield* provider.purchase.bind(
        tx,
        terms,
        offer.mappings[0].priceId,
        route,
      );
      attemptedId = purchaseId;
      return { purchaseId, payment, inclusions: offer.inclusions };
    }),
  ).pipe(
    Effect.mapError((error) =>
      error instanceof AcceptanceUnknown && "planId" in input
        ? new Errors.PreparationUnknown({
            customerId,
            planId: input.planId,
            purchaseId: attemptedId,
            cause: error.cause,
          })
        : error,
    ),
  );
  let work = yield* prepare;
  while ("prerequisite" in work) {
    previous = yield* work.prerequisite;
    work = yield* prepare;
  }
  return work;
});

// @lat: [[purchase#Handle uncertain payment]]
const resume = Effect.fnUntraced(function* <Action, E>(
  tx: JazzTransaction,
  tables: Tables,
  provider: PurchaseProvider<Action, E>,
  row: SynzaPurchase,
  input: Command,
) {
  const purchaseId = row.id;
  if (input.interaction !== undefined && input.interaction !== row.interaction)
    return yield* new Errors.PurchaseConflict({ purchaseId });
  const accepted = { purchaseId, inclusions: undefined, payment: null };
  if (row.acceptedAt && "purchaseId" in input) return accepted;
  const terms = yield* purchaseTerms(tx, tables, row);
  if (
    "planId" in input &&
    (terms.planId !== input.planId || terms.quantity !== BigInt(input.quantity ?? 1))
  )
    return yield* new Errors.PurchaseConflict({ purchaseId });
  if (row.acceptedAt) return accepted;
  const loaded = provider.resume(tx, terms);
  const { payment } = yield* "purchaseId" in input
    ? loaded
    : loaded.pipe(Effect.mapError((cause) => withPurchaseId(purchaseId, cause)));
  return { purchaseId, inclusions: undefined, payment };
});

// @lat: [[purchase#Accept payment]]
const completePurchase = Effect.fnUntraced(function* <Action, E>(
  ctx: Pick<BillingContext, "db" | "tables" | "destinations">,
  customerId: string,
  evidence: PaymentEvidence<Action, E>,
  inclusions: readonly SynzaPlanFeature[] | undefined,
) {
  const { purchaseId } = evidence.terms;
  const completed = yield* billingTransaction(ctx.db, (tx) =>
    acceptPayment(tx, ctx.tables, evidence, inclusions),
  ).pipe(
    Effect.mapError((error) =>
      error instanceof AcceptanceUnknown
        ? new Errors.AcceptanceUnknown({ customerId, purchaseId, cause: error.cause })
        : error,
    ),
  );
  if (completed) return accepted(purchaseId);
  // @lat: [[purchase#Payment interaction]]
  if (
    evidence.terms.interaction === "unattended" &&
    evidence.state.status === "interaction_required"
  )
    return yield* new Errors.PaymentRequired({ purchaseId });
  return yield* continuation(ctx.destinations, purchaseId, evidence.state);
});

// @lat: [[purchase#Read purchases]]
export const getPurchase = Effect.fnUntraced(function* (
  { db, tables }: Pick<BillingContext, "db" | "tables">,
  raw: Input.PurchaseKey,
) {
  const input = yield* Input.readKey(raw);
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const row = yield* find(tx, tables, input);
      if (Option.isNone(row)) return null;
      const [detail] = yield* summaries(tx, tables, [row.value]);
      return detail;
    }),
  );
});

// @lat: [[billingApi#Financial query pagination]]
export const listPurchases = Effect.fnUntraced(function* (
  { db, tables }: Pick<BillingContext, "db" | "tables">,
  raw: FinancialPage,
) {
  const { customerId, limit, offset } = yield* readPage(raw);
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const owner = yield* customer(tx, tables, customerId);
      const purchases = tables.synza_purchase.where({
        customerId: owner.id,
        acceptedAt: { isNull: false },
      });
      // Jazz has no aggregate count. Project IDs only for the exact total.
      const total = (yield* tx.all(purchases.select("id"))).length;
      const rows =
        offset >= total
          ? []
          : yield* tx.all(
              purchases
                .orderBy("acceptedAt", "desc")
                .orderBy("id", "desc")
                .limit(limit)
                .offset(offset),
            );
      const settled = rows.filter(
        (row): row is SynzaPurchase & { acceptedAt: Date } => row.acceptedAt !== null,
      );
      const data = yield* summaries(tx, tables, settled);
      return {
        data,
        limit,
        offset,
        total,
        hasMore: offset + limit < total,
      };
    }),
  );
});

const summaries = Effect.fnUntraced(function* <Row extends SynzaPurchase>(
  tx: JazzTransaction,
  tables: Tables,
  rows: readonly Row[],
) {
  const ids = [...new Set(rows.map((row) => row.planVersionId))];
  if (!ids.length) return [];
  const versions = yield* tx.all(tables.synza_plan_version.where({ id: { in: ids } }));
  const byId = new Map(versions.map((version) => [version.id, version]));
  const features = yield* tx.all(
    tables.synza_plan_feature.where({ planVersionId: { in: ids } }).include({ feature: true }),
  );
  const byVersion = Array.groupBy(features, (feature) => feature.planVersionId);
  const data = [];
  for (const row of rows) {
    const { planId, planVersionId, amount, currency, quantity, unitAmount } =
      yield* Effect.fromResult(
        retainedTerms(row, Option.fromUndefinedOr(byId.get(row.planVersionId))),
      );
    const includes = [];
    for (const { featureId, feature, limit } of byVersion[planVersionId] ?? []) {
      if (!feature)
        return yield* new InvalidPurchase({
          purchaseId: row.id,
          planVersionId,
          reason: { _tag: "MissingFeature", featureId },
        });
      includes.push({
        featureId: feature.featureId,
        limit: limit === null ? null : limit * quantity,
      });
    }
    data.push({
      purchaseId: row.id,
      ...(row.requestId !== null && { requestId: row.requestId }),
      planId,
      planVersionId,
      quantity,
      unitAmount,
      amount,
      currency,
      includes,
      acceptedAt: row.acceptedAt as Row["acceptedAt"],
    });
  }
  return data;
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
