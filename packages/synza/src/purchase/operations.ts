/* Decide what happens to a purchase. */
import { DateTime, Effect, Option, Predicate, Redacted } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { approve, approveCheckout } from "#api/destinations.ts";
import type { CheckoutDestinations, Destinations } from "#api/destinations.ts";
import { decodePlansEffect } from "#catalog/declarations.ts";
import type { Plan } from "#catalog/declarations.ts";
import { selectOffer } from "#catalog/selection.ts";
import type { AcceptedMappings } from "#catalog/selection.ts";
import { AcceptanceUnknown, billingTransaction } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaCustomer,
  SynzaPlanVersionPriceCurrency as Currency,
  SynzaPurchase,
} from "#jazz/bindings/jazz.generated.ts";

import * as Errors from "./errors.ts";
import * as Input from "./input.ts";
import { InvalidPurchase, purchaseTerms } from "./terms.ts";
import type { PaymentState, PurchaseTerms } from "./terms.ts";

export function purchases<Action, RouteErr, PrepareErr, SendErr, VerifyErr, ReconcileErr>(
  db: JazzDb,
  tables: Tables,
  plans: readonly Plan[],
  currency: Currency,
  provider: Provider<Action, RouteErr, PrepareErr, SendErr, VerifyErr, ReconcileErr>,
  policy: Destinations,
) {
  // @lat: [[purchase#Buy a Plan]]
  const purchase = Effect.fnUntraced(function* (raw: Input.Command) {
    const input = yield* Input.readCommand(raw);
    const destinations = yield* approveCheckout(policy, input);
    if ("purchaseId" in input) return yield* resumePurchase(input);
    const { customerId, planId, forceCheckout = false } = input;

    // @lat: [[billingApi#Return destinations]]
    const missingDestinations = () =>
      new Input.InvalidPurchaseInput({ reason: { _tag: "CheckoutDestinations", customerId } });
    if (forceCheckout && Option.isNone(destinations)) return yield* missingDestinations();
    const offer = yield* selectPurchaseOffer(customerId, planId);
    const route = yield* provider.selectRoute(offer.owner, forceCheckout, destinations);
    const prepare = yield* Effect.fromOption(route, missingDestinations);
    const { send, purchaseId } = yield* preparePurchase(offer, prepare);

    // Dispatch only after acceptance. Keep the new ID when a failure lacks it.
    return yield* send.pipe(
      Effect.andThen(verifyPurchase(customerId, purchaseId)),
      Effect.mapError((cause) => withPurchaseId(purchaseId, cause)),
    );
  });

  const selectPurchaseOffer = Effect.fnUntraced(function* (customerId: string, planId: string) {
    const catalog = yield* decodePlansEffect(plans);
    return yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const owner = yield* customer(tx, customerId);
        const selected = yield* selectOffer(
          tx,
          tables,
          catalog,
          currency,
          planId,
          provider.mappings,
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
  const preparePurchase = Effect.fnUntraced(function* (
    { owner, planId, planVersionId, amount }: PurchaseOffer,
    prepare: PreparePayment<PrepareErr, SendErr>,
  ) {
    const { customerId } = owner;
    // Jazz can lose the verdict after the callback has assigned the purchase ID.
    let attemptedId: string | undefined;
    return yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        attemptedId = undefined;
        const current = yield* customer(tx, customerId);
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
        const { send } = yield* prepare(tx, terms);
        attemptedId = purchaseId;
        return { send, purchaseId };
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
  const resumePurchase = Effect.fnUntraced(function* (key: Input.PurchaseKey) {
    const { customerId, purchaseId } = key;
    const row = yield* billingTransaction(db, (tx) => find(tx, key));
    const { acceptedAt } = yield* Effect.fromOption(
      row,
      () =>
        new Errors.PurchaseResourceNotFound({
          reason: { _tag: "Purchase", customerId, purchaseId },
        }),
    );
    if (acceptedAt !== null) return accepted(purchaseId);
    return yield* verifyPurchase(customerId, purchaseId);
  });

  // @lat: [[purchase#Accept payment]]
  const verifyPurchase = Effect.fnUntraced(function* (customerId: string, purchaseId: string) {
    const evidence = yield* provider.verify(purchaseId);
    const completed = yield* billingTransaction(db, (tx) => complete(tx, evidence)).pipe(
      Effect.mapError((error) =>
        error instanceof AcceptanceUnknown
          ? new Errors.AcceptanceUnknown({ customerId, purchaseId, cause: error.cause })
          : error,
      ),
    );
    if (completed) return accepted(purchaseId);
    return yield* continuation(policy, purchaseId, evidence.state);
  });

  // @lat: [[purchase#Accept payment]]
  const complete = Effect.fnUntraced(function* (
    tx: JazzTransaction,
    evidence: PaymentEvidence<Action, ReconcileErr>,
  ) {
    const { terms, state, reconcile } = evidence;
    const { purchaseId, customerId, planVersionId } = terms;
    const row = yield* tx.one(
      tables.synza_purchase.where({ id: purchaseId, customerId, planVersionId }),
    );
    const owner = yield* tx.one(tables.synza_customer.where({ id: customerId }));
    if (Option.isNone(owner) || Option.isNone(row))
      return yield* new InvalidPurchase({
        purchaseId,
        planVersionId,
        reason: {
          _tag: Option.isNone(owner) ? "MissingOwner" : "MissingPurchase",
          customerId,
        },
      });
    const settled = state.status === "settled";
    if (row.value.acceptedAt !== null) {
      yield* reconcile(tx, settled ? "backfill" : "validate");
      return true;
    }
    yield* reconcile(tx, "record");
    if (settled) yield* grant(tx, terms);
    return settled;
  });

  // @lat: [[purchase#Accept payment]]
  const grant = Effect.fnUntraced(function* (tx: JazzTransaction, terms: PurchaseTerms) {
    const { purchaseId, customerId, planVersionId } = terms;
    const acceptedAt = yield* DateTime.nowAsDate;
    yield* tx.update(tables.synza_purchase, purchaseId, { acceptedAt });
    const inclusions = yield* tx.all(tables.synza_plan_feature.where({ planVersionId }));
    for (const { featureId, limit } of inclusions)
      yield* tx.insert(tables.synza_entitlement, {
        customerId,
        purchaseId,
        featureId,
        limit,
        balance: limit,
      });
    // @lat: [[activity#Activity kinds]]
    yield* tx.insert(tables.synza_activity_log, {
      customerId,
      purchaseId,
      planVersionId,
      kind: "purchase.accepted",
      effectiveAt: acceptedAt,
      recordedAt: acceptedAt,
      details: {},
    });
  });

  // @lat: [[purchase#Read purchases]]
  const getPurchase = Effect.fnUntraced(function* (raw: Input.PurchaseKey) {
    const input = yield* Input.readKey(raw);
    const result = yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const row = yield* find(tx, input);
        return yield* Effect.transposeOption(Option.map(row, (purchase) => summary(tx, purchase)));
      }),
    );
    if (Option.isNone(result)) return null;
    const { acceptedAt } = result.value;
    if (acceptedAt !== null) return { ...result.value, acceptedAt, ...accepted(input.purchaseId) };
    const evidence = yield* provider.verify(input.purchaseId);
    yield* billingTransaction(db, (tx) => evidence.reconcile(tx, "validate"));
    const state = yield* continuation(policy, evidence.terms.purchaseId, evidence.state);
    return { ...result.value, acceptedAt, ...state };
  });

  // @lat: [[billingApi#Financial query pagination]]
  const listPurchases = Effect.fnUntraced(function* (raw: Input.PurchasePage) {
    const { customerId, limit = 50, offset = 0 } = yield* Input.readPage(raw);
    return yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const owner = yield* customer(tx, customerId);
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
          Effect.map(summary(tx, row), (value) => ({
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

  const summary = Effect.fnUntraced(function* (tx: JazzTransaction, row: SynzaPurchase) {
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

  const customer = Effect.fnUntraced(function* (tx: JazzTransaction, customerId: string) {
    const row = yield* tx.one(tables.synza_customer.where({ customerId }));
    return yield* Effect.fromOption(
      row,
      () => new Errors.PurchaseResourceNotFound({ reason: { _tag: "Customer", customerId } }),
    );
  });

  const find = Effect.fnUntraced(function* (tx: JazzTransaction, input: Input.PurchaseKey) {
    const owner = yield* customer(tx, input.customerId);
    return yield* tx.one(
      tables.synza_purchase.where({ id: input.purchaseId, customerId: owner.id }),
    );
  });

  return { purchase, getPurchase, listPurchases, complete };
}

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

type Tables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_purchase"
  | "synza_plan_feature"
  | "synza_plan_version"
  | "synza_entitlement"
  | "synza_activity_log"
>;
interface PurchaseOffer {
  readonly owner: SynzaCustomer;
  readonly planId: string;
  readonly planVersionId: string;
  readonly amount: bigint;
}
interface PaymentEvidence<Action, E> {
  readonly terms: PurchaseTerms;
  readonly state: PaymentState<Action>;
  readonly reconcile: (
    tx: JazzTransaction,
    mode: "validate" | "record" | "backfill",
  ) => Effect.Effect<void, E>;
}

interface PreparedPayment<SendErr> {
  readonly send: Effect.Effect<void, SendErr>;
}

type PreparePayment<PrepareErr, SendErr> = (
  tx: JazzTransaction,
  terms: PurchaseTerms,
) => Effect.Effect<PreparedPayment<SendErr>, PrepareErr>;

interface Provider<Action, RouteErr, PrepareErr, SendErr, VerifyErr, ReconcileErr> {
  readonly mappings: AcceptedMappings;
  readonly selectRoute: (
    customer: SynzaCustomer,
    forceCheckout: boolean,
    destinations: Option.Option<CheckoutDestinations>,
  ) => Effect.Effect<Option.Option<PreparePayment<PrepareErr, SendErr>>, RouteErr>;
  readonly verify: (
    purchaseId: string,
  ) => Effect.Effect<PaymentEvidence<Action, ReconcileErr>, VerifyErr>;
}
