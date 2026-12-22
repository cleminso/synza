/* Coordinate purchase preparation, payment verification and purchase reads. */
import { Array, Effect, Option, Predicate, Redacted } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { commands } from "#api/commands.ts";
import { approve, approveCheckout } from "#api/destinations.ts";
import type { CheckoutDestinations, Destinations } from "#api/destinations.ts";
import { defineEndpoint } from "#api/http.ts";
import { notifyCustomer } from "#api/notifications.ts";
import type { Handlers } from "#api/notifications.ts";
import { defineOperation } from "#api/operation.ts";
import { pageResult, readPage } from "#api/pagination.ts";
import { selectPurchaseOffer } from "#catalog/offers.ts";
import type { PurchaseOffer } from "#catalog/offers.ts";
import type { CatalogProvider } from "#catalog/publication.ts";
import { saveProfile } from "#customer/operations.ts";
import { requireCustomerId } from "#customer/read.ts";
import type { Customer } from "#customer/read.ts";
import { AcceptanceUnknown, billingTransaction } from "#jazz/billingTransaction.ts";
import type {
  SynzaCustomer,
  SynzaPlanFeature,
  SynzaPurchase,
  SynzaPurchaseInteraction,
} from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";
import type { Observations } from "#subscription/read.ts";

import { acceptPayment } from "./acceptance.ts";
import type { PaymentEvidence, PaymentState } from "./acceptance.ts";
import * as Errors from "./errors.ts";
import * as Input from "./input.ts";
import { InvalidPurchase, purchaseTerms, retainedTerms } from "./terms.ts";
import type { PurchaseTerms } from "./terms.ts";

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
  | { readonly route: "unavailable"; readonly customerRef: string }
  | { readonly route: "direct"; readonly customerRef: string; readonly methodId: string }
  | (CheckoutDestinations & { readonly route: "checkout"; readonly customerRef: string });

type RouteSelection<E> = PaymentRoute | { readonly prerequisite: Effect.Effect<PaymentRoute, E> };

export interface PurchaseProvider<Action, E> {
  readonly selectRoute: (
    tx: JazzTransaction,
    owner: SynzaCustomer,
    interaction: SynzaPurchaseInteraction,
    destinations: Option.Option<CheckoutDestinations>,
    amount: bigint,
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

type PurchaseResources<Action, E> = Pick<
  BillingContext,
  "db" | "tables" | "catalog" | "destinations"
> & {
  readonly on?: Handlers | undefined;
  readonly provider: {
    readonly catalog: Pick<CatalogProvider, "mappings">;
    readonly subscription: { readonly observations: Observations };
    readonly purchase: PurchaseProvider<Action, E>;
  };
};
type Tables = BillingContext["tables"];

// @lat: [[purchase#Buy a Plan]]
export const purchase = Object.assign(
  defineOperation(Input.readCommand)(
    Effect.fnUntraced(function* <Action, E>(ctx: PurchaseResources<Action, E>, input: Command) {
      const destinations = yield* approveCheckout(ctx.destinations, input);
      return yield* executePurchase(ctx, input, destinations);
    }),
  ),
  defineEndpoint({
    command: commands.purchase,
    input: Input.readRequest,
    execute: (ctx, input, { destinations, caller }) =>
      executePurchase(ctx, input, destinations, caller.profile),
  }),
);

const executePurchase = Effect.fnUntraced(function* <Action, E>(
  ctx: PurchaseResources<Action, E>,
  input: Command,
  destinations: Option.Option<CheckoutDestinations>,
  profile?: Customer,
) {
  const work = yield* preparePurchase(ctx, input, destinations, profile);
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
  ctx: PurchaseResources<Action, E>,
  input: Command,
  destinations: Option.Option<CheckoutDestinations>,
  profile: Customer | undefined,
) {
  const { db, tables, catalog, provider } = ctx;
  const { customerId } = input;
  // A retry may observe a replacement Customer. Never redirect the call.
  let nativeId: string | undefined;
  let captured: { offer: PurchaseOffer; route: PaymentRoute } | undefined;
  let attemptedId: string | undefined;
  const prepare = billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      attemptedId = undefined;
      const current = yield* tx.one(tables.synza_customer.where({ customerId }));
      const existing = Option.getOrUndefined(current);
      nativeId ??= existing?.id;
      if (existing?.id !== nativeId) return yield* new Errors.ChangedCustomer({ customerId });
      if (!existing && (!profile || "purchaseId" in input)) {
        return yield* new Errors.PurchaseResourceNotFound({
          reason: { _tag: "Customer", customerId },
        });
      }
      // @lat: [[customer#Identify HTTP requests]]
      if (existing && ("purchaseId" in input || input.requestId)) {
        const key =
          "purchaseId" in input ? { id: input.purchaseId } : { requestId: input.requestId };
        const row = yield* tx.one(tables.synza_purchase.where({ customerId: existing.id, ...key }));
        if (Option.isSome(row)) {
          const work = yield* resume(tx, tables, provider.purchase, row.value, input);
          if (profile && !captured) yield* saveProfile(tx, tables, profile, existing, catalog);
          return work;
        }
      }
      if ("purchaseId" in input)
        return yield* new Errors.PurchaseResourceNotFound({
          reason: { _tag: "Purchase", customerId, purchaseId: input.purchaseId },
        });
      const { planId, requestId, interaction = "interactive" } = input;
      const quantity = BigInt(input.quantity ?? 1);
      const offer = captured?.offer ?? (yield* admitPurchase(tx, ctx, planId, quantity));

      // @lat: [[billingApi#Return destinations]]
      const missingDestinations = () =>
        new Input.InvalidPurchaseInput({ reason: { _tag: "CheckoutDestinations", customerId } });
      if (interaction === "hosted" && Option.isNone(destinations))
        return yield* missingDestinations();
      const saved =
        profile && !captured
          ? yield* saveProfile(tx, tables, profile, existing, catalog)
          : undefined;
      const owner = saved?.customer ?? Option.getOrThrow(current);
      const activatedOwner = saved?.activated ? owner.id : undefined;
      const amount = offer.amountCents * quantity;
      const route =
        captured?.route ??
        (yield* provider.purchase.selectRoute(tx, owner, interaction, destinations, amount));
      if ("prerequisite" in route) return { ...route, offer, ownerId: owner.id, activatedOwner };
      // @lat: [[purchase#Payment interaction]]
      if (route.route === "unavailable") {
        if (interaction !== "unattended") return yield* missingDestinations();
        // Only a named intent must survive a later change of payment method.
        if (!requestId) return yield* new Errors.PaymentRequired({});
      }
      const { planVersionId } = offer;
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
        amount,
        currency: offer.currency,
      };
      const { payment } = yield* provider.purchase.bind(tx, terms, offer.priceId, route);
      attemptedId = purchaseId;
      return { purchaseId, payment, inclusions: offer.inclusions, activatedOwner };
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
  if ("activatedOwner" in work && work.activatedOwner)
    yield* notifyCustomer(ctx, work.activatedOwner);
  while ("prerequisite" in work) {
    // Published terms and mappings are retained. Only identity and request ownership can change.
    nativeId = work.ownerId;
    captured = { offer: work.offer, route: yield* work.prerequisite };
    work = yield* prepare;
  }
  return work;
});

// @lat: [[purchase#Buy a Plan]]
const admitPurchase = Effect.fnUntraced(function* <Action, E>(
  tx: JazzTransaction,
  ctx: PurchaseResources<Action, E>,
  planId: string,
  quantity: bigint,
) {
  const selected = yield* selectPurchaseOffer(tx, ctx, planId).pipe(
    Effect.catchTag("NotOneTimePlan", () =>
      Effect.fail(new Input.InvalidPurchaseInput({ reason: { _tag: "OneTimePlan", planId } })),
    ),
  );
  if (Option.isNone(selected))
    return yield* new Errors.PurchaseResourceNotFound({ reason: { _tag: "Plan", planId } });
  const offer = selected.value;

  // @lat: [[purchase#Grant access or units]]
  if (
    (quantity !== 1n && !offer.allowQuantity) ||
    offer.inclusions.some(
      ({ limit }) => limit !== null && limit * quantity > Number.MAX_SAFE_INTEGER,
    )
  )
    return yield* new Input.InvalidPurchaseInput({ reason: { _tag: "Quantity", planId } });
  return offer;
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
export const getPurchase = defineOperation(Input.readKey)((
  { db, tables }: Pick<BillingContext, "db" | "tables">,
  input,
) => {
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const customerId = yield* requireCustomerId(tx, tables, input.customerId);
      const row = yield* tx.one(tables.synza_purchase.where({ id: input.purchaseId, customerId }));
      if (Option.isNone(row)) return null;
      const [detail] = yield* summaries(tx, tables, [row.value]);
      return detail;
    }),
  );
});

// @lat: [[billingApi#Financial query pagination]]
export const listPurchases = defineOperation(readPage)((
  { db, tables }: Pick<BillingContext, "db" | "tables">,
  page,
) => {
  const { limit, offset } = page;
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const customerId = yield* requireCustomerId(tx, tables, page.customerId);
      const purchases = tables.synza_purchase.where({ customerId, acceptedAt: { isNull: false } });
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
      return pageResult(data, total, page);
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
