/* Execute Subscription commands against the Customer's current commitments. */
import { DateTime, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { approveCheckout } from "#api/destinations.ts";
import type { CheckoutDestinations } from "#api/destinations.ts";
import { SynzaError } from "#api/publicError.ts";
import { acceptedMappings, selectFreeOffer, selectPaidTerms } from "#catalog/selection.ts";
import { findVersion, sameBillingChoice } from "#catalog/versions.ts";
import type { CatalogEntry } from "#catalog/versions.ts";
import { saveProfile } from "#customer/operations.ts";
import type { Customer } from "#customer/read.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import { notifyCustomer } from "#notifications.ts";
import type {
  CustomerAssociation,
  PaymentAction,
  RenewalEvidence,
  ReplacementTerms,
  StartRoute,
  SubscriptionProvider,
} from "#provider.ts";
import type { BillingContext, PaymentContext } from "#setup/context.ts";

import { activateFree } from "./activation.ts";
import { readCommand, readRenewal } from "./api.ts";
import type { RenewalInput, SubscribeInput } from "./api.ts";
import { readSubscriber } from "./read.ts";
import type { Commitment } from "./read.ts";
import { replacementSource, selectPaidOperation, selectPlan, selectRenewal } from "./selection.ts";
import type {
  PaidContinuation,
  RecurringPrice,
  SelectionIdentity,
  SubscribeContext,
} from "./selection.ts";

export const subscribe = Effect.fn("subscribe")(function* <Action extends PaymentAction>(
  ctx: Context<Action>,
  input: SubscribeInput,
) {
  const command = yield* readCommand(input);
  const destinations = yield* approveCheckout(ctx.destinations, command);
  return yield* executeSubscribe(ctx, command, undefined, destinations);
});

type Context<Action> = PaymentContext & {
  readonly provider: {
    readonly customer: BillingContext["provider"]["customer"];
    readonly subscription: SubscriptionProvider<Action>;
  };
};
const accepted = { status: "accepted", paymentUrl: null } as const;
const scheduled = { status: "scheduled", paymentUrl: null } as const;

// @lat: [[subscription#Subscription command decisions]]
export const cancel = Effect.fn("cancel")(function* (
  ctx: BillingContext,
  input: RenewalInput,
  profile?: Customer,
) {
  const command = profile ? input : yield* readRenewal(input);
  const renew = yield* prepareAgreement(ctx, "cancel", command, profile);
  yield* confirmIntent(ctx, "end", yield* renew);
  return { status: "scheduled" } as const;
});

// @lat: [[subscription#Resume]]
export const resume = Effect.fn("resume")(function* (
  ctx: BillingContext,
  input: RenewalInput,
  profile?: Customer,
) {
  const command = profile ? input : yield* readRenewal(input);
  const renew = yield* prepareAgreement(ctx, "resume", command, profile);
  yield* confirmIntent(ctx, "clear", yield* renew);
  return { status: "accepted" } as const;
});

// @lat: [[subscription#New subscriptions#Plan selection]]
export const executeSubscribe = Effect.fnUntraced(function* <Action>(
  ctx: Context<Action>,
  input: SubscribeInput,
  profile?: Customer,
  destinations: Option.Option<CheckoutDestinations> = Option.none(),
  authorize?: (permission: AdditionalAuthorization) => Effect.Effect<void, SynzaError>,
) {
  const work = yield* prepareSubscription(ctx, input, profile, destinations, !!authorize);
  if (work.kind === "end") {
    yield* confirmIntent(ctx, "end", yield* work.renew);
    return scheduled;
  }
  if (work.kind === "accepted") {
    if (work.changed) yield* notifyCustomer(ctx, work.changed);
    return accepted;
  }
  let execute;
  if (work.kind === "paid") execute = work.execute;
  else {
    if (!authorize) return yield* Effect.fail(new SynzaError("FORBIDDEN"));
    yield* authorize(work.authorization);
    const renew = yield* prepareAgreement(
      ctx,
      work.authorization.action,
      { customerId: input.customerId, planId: work.authorization.planId },
      profile,
      work,
    );
    if (work.kind === "authorize") {
      yield* confirmIntent(ctx, "end", yield* renew);
      return scheduled;
    }
    execute = withdrawAndReplace(ctx, work, renew);
  }
  const { outcome, changed } = yield* execute;
  if (changed) yield* notifyCustomer(ctx, changed);
  if (outcome.status === "unknown") return yield* Effect.fail(new SynzaError("OUTCOME_UNKNOWN"));
  if (outcome.status === "closed") return yield* Effect.fail(new SynzaError("CONFLICT"));
  if (outcome.status === "payment_required")
    return yield* Effect.fail(new SynzaError("PAYMENT_REQUIRED"));
  if (outcome.status !== "open") return outcome;
  if (!outcome.paymentUrl || !outcome.destinations)
    return yield* Effect.fail(new SynzaError("PAYMENT_REQUIRED"));
  yield* approveCheckout(ctx.destinations, outcome.destinations);
  return { status: "interaction_required", paymentUrl: outcome.paymentUrl } as const;
});

type Replacement = { sourceId: string; customerId: string; terms: ReplacementTerms };
type Withdrawal = Replacement & { scheduledId: string | undefined; cutoff: number | undefined };

// @lat: [[billingApi#Customer resolution]]
const prepareAgreement = Effect.fnUntraced(function* (
  ctx: Context<unknown>,
  action: "cancel" | "resume",
  { customerId, planId }: RenewalInput,
  profile: Customer | undefined,
  authorized?: { sourceId: string; versionId: string } | Withdrawal,
) {
  let original = authorized?.sourceId;
  return yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const { owner, selections } = yield* readSubscriber(tx, ctx.tables, customerId);
      const source = selections.find(
        (row) => row.phase === "accepted" && row.planVersion.planId === planId,
      );
      if (!owner || !source)
        return yield* Effect.fail(new SynzaError(original ? "CONFLICT" : "NOT_FOUND"));
      original ??= source.id;
      if (source.id !== original || source.planVersion.prices === null)
        return yield* Effect.fail(new SynzaError("CONFLICT"));
      if (authorized && "terms" in authorized) {
        const target = selections.find((row) => row.sourceAssignmentId === source.id);
        if (
          owner.id !== authorized.customerId ||
          source.accessEndsAt?.getTime() !== authorized.cutoff ||
          target?.id !== authorized.scheduledId ||
          (target && target.phase !== "scheduled")
        )
          return yield* Effect.fail(new SynzaError("CONFLICT"));
      }
      const subscriber = { owner, profile, selections };
      return yield* bindAgreement(tx, ctx, subscriber, source, action, authorized);
    }),
  );
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
const bindAgreement = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: Context<unknown>,
  { owner, profile, selections }: Pick<ExistingSubscriber, "owner" | "profile" | "selections">,
  source: Commitment,
  action: "cancel" | "resume",
  target?: { versionId: string } | Replacement,
) {
  const requestedVersionId = target && "versionId" in target ? target.versionId : undefined;
  const replacementTiming = target && "terms" in target ? target.terms.timing : undefined;
  const selection = yield* Effect.fromResult(selectRenewal(selections, source, requestedVersionId));

  const provider = ctx.provider.subscription;
  const notify = ({ changed }: { changed?: string | undefined }) =>
    changed ? notifyCustomer(ctx, changed) : Effect.void;
  const agreement = {
    assignmentId: source.id,
    customerId: owner.id,
    selection,
    notify,
  };
  const renew = yield* action === "cancel"
    ? provider.cancel(tx, agreement)
    : provider.resume(tx, agreement, replacementTiming);
  if (profile) yield* saveProfile(tx, ctx.tables, profile, owner, ctx.catalog);
  return renew;
});

// @lat: [[subscription#Subscription results]]
const confirmIntent = Effect.fnUntraced(function* (
  ctx: Context<unknown>,
  desired: "end" | "clear",
  { changed, outcome }: RenewalEvidence,
) {
  if (changed) yield* notifyCustomer(ctx, changed);
  if (outcome === "unknown") return yield* Effect.fail(new SynzaError("OUTCOME_UNKNOWN"));
  if (outcome !== desired) return yield* Effect.fail(new SynzaError("CONFLICT"));
});

type PreparedStart = { association: CustomerAssociation; route: StartRoute };
type Execution<Action> = {
  tx: JazzTransaction;
  ctx: Context<Action>;
  original: SelectionIdentity;
  requiresAuthorization: boolean;
};

const prepareSubscription = Effect.fnUntraced(function* <Action>(
  ctx: Context<Action>,
  input: SubscribeInput,
  profile: Customer | undefined,
  destinations: Option.Option<CheckoutDestinations>,
  requiresAuthorization: boolean,
) {
  const { db, tables, catalog } = ctx;
  const entry = catalog.entries.find((item) => item.plan.id === input.planId);
  // Only identity survives a rejected transaction. An empty slot differs from an unevaluated one.
  const original: SelectionIdentity = {};
  const checkout = Option.isSome(destinations)
    ? ({ route: "checkout", destinations: destinations.value } as const)
    : undefined;
  const prepare = (profile: Customer | undefined, prepared?: PreparedStart) =>
    billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const execution = { tx, ctx, original, requiresAuthorization };
        const subCtx = yield* loadSubscribeContext(execution, input, profile, entry);
        const decision = yield* Effect.fromResult(selectPlan(subCtx, original));

        if (decision.kind === "paid")
          return yield* preparePaid(execution, subCtx, decision, checkout, prepared);
        if (decision.kind === "free") return yield* startFree(execution, subCtx);

        if (!subCtx.owner) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
        // @lat: [[subscription#Cancel and move to Free]]
        if (decision.kind === "end") {
          const { paid, versionId: captured, authorization } = decision;
          const versionId =
            captured ?? (entry && Option.getOrUndefined(yield* findVersion(tx, tables, entry))?.id);
          if (!versionId) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
          original.end = { sourceId: paid.id, versionId };
          if (requiresAuthorization)
            return { kind: "authorize", authorization, ...original.end } as const;
          const renew = yield* bindAgreement(tx, ctx, subCtx, paid, "cancel", original.end);
          return { kind: "end", renew } as const;
        }
        if (decision.kind === "freeAssigned") {
          original.source = Option.some(decision.same.id);
          if (profile) yield* saveProfile(tx, tables, profile, subCtx.owner, catalog);
          return { kind: "accepted", changed: undefined } as const;
        }
        return yield* continuePaid(execution, subCtx, decision);
      }),
    );

  const first = yield* prepare(profile);
  if (first.kind !== "prepare") return first;

  const { customer, provider } = first;
  original.customerId = customer.id;
  original.source = Option.fromNullishOr(first.sourceId);
  if (first.activated) yield* notifyCustomer(ctx, customer.id);

  const association = first.association ?? (yield* provider.customer.associate(customer));
  const direct =
    !input.forceCheckout && (yield* provider.subscription.canStartDirect(association.providerId));
  const route = direct ? ({ route: "direct" } as const) : checkout;
  if (!route) return yield* Effect.fail(new SynzaError("INVALID_INPUT"));

  const next = yield* prepare(undefined, { association, route });
  if (next.kind === "prepare") return yield* Effect.fail(new SynzaError("CONFLICT"));
  return next;
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
const loadSubscribeContext = Effect.fnUntraced(function* (
  { tx, ctx, original }: Execution<unknown>,
  input: SubscribeInput,
  profile: Customer | undefined,
  entry: CatalogEntry | undefined,
) {
  const { owner, selections } = yield* readSubscriber(tx, ctx.tables, input.customerId);
  if (owner) original.customerId ??= owner.id;
  if (owner?.id !== original.customerId) return yield* Effect.fail(new SynzaError("CONFLICT"));
  const subCtx: SubscribeContext | undefined = profile
    ? { owner, profile, input, entry, selections }
    : owner && { owner, profile, input, entry, selections };
  if (!subCtx) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
  return subCtx;
});

type ExistingSubscriber = SubscribeContext & { readonly owner: SynzaCustomer };
type AdditionalAuthorization = { readonly action: "cancel" | "resume"; readonly planId: string };

const continuePaid = Effect.fnUntraced(function* <Action>(
  execution: Execution<Action>,
  subscriber: ExistingSubscriber,
  decision: PaidContinuation,
) {
  const { tx, ctx, original } = execution;
  const { tables, catalog } = ctx;
  const { input, owner, profile } = subscriber;
  const { planId } = input;
  const { same } = decision;
  original.continuation = same.id;

  // @lat: [[subscription#Change the billing cycle]]
  if (decision.kind === "cycle") {
    const { cycle, prices } = decision;
    const { provider } = ctx;

    const mappings = yield* acceptedMappings(
      tx,
      same.planVersionId,
      prices,
      provider.catalog.mappings,
    );
    const mapping = mappings.find((row) => sameBillingChoice(row, cycle));
    if (!mapping) return yield* Effect.fail(new SynzaError("NOT_FOUND"));

    return yield* prepareReplacement(execution, subscriber, same, {
      planId,
      planVersionId: same.planVersionId,
      priceId: mapping.priceId,
      interval: cycle.interval,
      intervalCount: cycle.intervalCount,
      timing: "periodEnd",
      sameCycle: false,
    });
  }

  // @lat: [[subscription#Select the current Plan]]
  if (
    decision.kind === "assigned" &&
    (yield* ctx.provider.subscription.hasPendingMutation(tx, same.id, owner.id))
  )
    return yield* Effect.fail(new SynzaError("CONFLICT"));

  if (profile) yield* saveProfile(tx, tables, profile, owner, catalog);
  if (decision.kind === "assigned") return { kind: "accepted", changed: undefined } as const;
  const provider = ctx.provider.subscription;
  const execute = yield* decision.kind === "continueChange"
    ? provider.continueChange(tx, decision.sourceId, owner.id, same.id, decision.timing)
    : provider.continueStart(tx, same.id, owner.id);
  return { kind: "paid", execute } as const;
});

const preparePaid = Effect.fnUntraced(function* <Action>(
  execution: Execution<Action>,
  subscriber: SubscribeContext,
  { entry, cycle }: { entry: CatalogEntry; cycle: RecurringPrice },
  checkout: StartRoute | undefined,
  prepared?: PreparedStart,
) {
  const { tx, ctx, original } = execution;
  const { provider, tables, catalog } = ctx;
  const { input, owner, profile, selections } = subscriber;
  const { planId } = input;

  if (!original.paid) {
    const terms = yield* selectPaidTerms(tx, tables, entry, cycle, provider.catalog.mappings);
    if (!terms) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
    original.paid = { version: terms.version, priceId: terms.mapping.priceId, ...cycle };
  }
  const { version, priceId, interval, intervalCount } = original.paid;
  const group = version.groupId;
  const operation = yield* Effect.fromResult(
    selectPaidOperation(input, selections, original.paid, original.source),
  );
  if (operation.kind === "replace") {
    if (!subscriber.owner) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
    original.source = Option.some(operation.source.id);
    return yield* prepareReplacement(execution, subscriber, operation.source, {
      planId,
      planVersionId: version.id,
      priceId,
      interval,
      intervalCount,
      sameCycle: operation.sameCycle,
      timing: operation.timing,
    });
  }

  const { source } = operation;
  const route = prepared?.route ?? (input.forceCheckout ? checkout : undefined);
  if (input.forceCheckout && !route) return yield* Effect.fail(new SynzaError("INVALID_INPUT"));
  const saved = profile
    ? yield* saveProfile(tx, tables, profile, owner, catalog)
    : { customer: owner, defaults: undefined, activated: false };
  const { customer } = saved;
  const sourceId = source?.id ?? (group !== null ? saved.defaults?.get(group) : undefined) ?? null;
  if (owner) original.source = Option.fromNullishOr(sourceId);
  // The accepted mapping cannot change independently of the native Customer.
  const link =
    !prepared && owner ? yield* provider.customer.readAssociation(tx, customer.id) : Option.none();
  const association = prepared?.association ?? Option.getOrUndefined(link);
  if (!association || !route)
    return {
      kind: "prepare",
      customer,
      provider,
      association,
      sourceId,
      activated: saved.activated,
    } as const;

  const target = yield* tx.insert(tables.synza_subscription, {
    customerId: customer.id,
    planVersionId: version.id,
    billingInterval: interval,
    billingIntervalCount: intervalCount,
    phase: "pending",
    sourceAssignmentId: sourceId,
  });
  const execute = yield* provider.subscription.bindStart(
    tx,
    target.id,
    association,
    priceId,
    route,
  );
  return { kind: "paid", execute } as const;
});

// @lat: [[subscription#Subscription command decisions]]
const prepareReplacement = Effect.fnUntraced(function* <Action>(
  { tx, ctx, requiresAuthorization }: Execution<Action>,
  subscriber: ExistingSubscriber,
  source: Commitment,
  terms: ReplacementTerms,
) {
  const { owner, profile, selections } = subscriber;
  const scheduled = selections.find(
    (row) => row.sourceAssignmentId === source.id && row.phase === "scheduled",
  );
  if (source.accessEndsAt || scheduled) {
    const work = {
      sourceId: source.id,
      customerId: owner.id,
      terms,
    } as const;
    if (requiresAuthorization)
      return {
        kind: "authorizeResume",
        ...work,
        authorization: { action: "resume", planId: source.planVersion.planId },
        scheduledId: scheduled?.id,
        cutoff: source.accessEndsAt?.getTime(),
      } as const;
    const renew = yield* bindAgreement(tx, ctx, subscriber, source, "resume", work);
    return { kind: "paid", execute: withdrawAndReplace(ctx, work, renew) } as const;
  }
  const execute = yield* ctx.provider.subscription.replace(tx, source.id, owner.id, terms);
  if (profile) yield* saveProfile(tx, ctx.tables, profile, owner, ctx.catalog);
  return { kind: "paid", execute } as const;
});

// @lat: [[subscription#Subscription command decisions]]
const withdrawAndReplace = Effect.fnUntraced(function* <Action, E>(
  ctx: Context<Action>,
  work: Replacement,
  renew: Effect.Effect<RenewalEvidence, E>,
) {
  const evidence = yield* renew;
  if (evidence.outcome !== "clear") yield* confirmIntent(ctx, "clear", evidence);

  // A confirmed withdrawal survives refusal or interruption of the purchase.
  const purchase = billingTransaction(ctx.db, (tx) =>
    ctx.provider.subscription.replace(tx, work.sourceId, work.customerId, work.terms),
  ).pipe(Effect.flatten);
  const result = yield* purchase.pipe(
    Effect.onError(() => (evidence.changed ? notifyCustomer(ctx, evidence.changed) : Effect.void)),
  );
  return { ...result, changed: result.changed ?? evidence.changed };
});

const startFree = Effect.fnUntraced(function* (
  { tx, ctx, original }: Execution<unknown>,
  { owner, profile, selections, entry }: SubscribeContext,
) {
  const { tables, catalog } = ctx;
  if (!entry) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
  const offer = yield* selectFreeOffer(tx, tables, entry);
  if (!offer) return yield* Effect.fail(new SynzaError("NOT_FOUND"));
  if (!owner) {
    original.source = Option.none();
    const { customer } = yield* saveProfile(tx, tables, profile, undefined, catalog, offer);
    return { kind: "accepted", changed: customer.id } as const;
  }
  const { groupId } = offer.planVersion;
  const source = yield* Effect.fromResult(replacementSource(selections, groupId, original.source));
  original.source = Option.fromNullishOr(source?.id);
  if (profile) yield* saveProfile(tx, tables, profile, owner, catalog);
  const activatedAt = yield* DateTime.nowAsDate;
  yield* activateFree(tx, tables, owner.id, activatedAt, offer, source);
  return { kind: "accepted", changed: owner.id } as const;
});
