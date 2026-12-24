/* Reserve one Stripe route and verify the same Start for commands and signed deliveries. */
import { Effect, Option, Redacted, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { acceptStart, billingTransaction, readStart, SubscriptionConflict } from "synza/provider";
import type {
  CheckoutDestinations,
  SubscriptionPaymentState,
  StartProvider,
  SubscriptionTerms,
  StripeAuthenticationAction,
  SubscriptionWithVersion,
} from "synza/provider";

import { createAndBind, customerMapping } from "#customer/provider.ts";
import { resolveInvoicePayment } from "#invoice/payment.ts";
import type { SynzaStripeSubscription } from "#jazz/bindings/jazz.generated.ts";
import { paymentPreference } from "#payment-method/route.ts";
import type { StripeContext } from "#setup/context.ts";
import type { StripeFailure } from "#setup/error.ts";
import { id, paymentUrl, invalidResponse, validId } from "#setup/read.ts";
import { UnhandledWebhook } from "#webhook/processing.ts";

import { checkInvoiceClaim, itemPeriod, selectionTerms } from "./agreement.ts";
import { creationInvoice, findStart, retrieveInvoice, retrieveSubscription } from "./discovery.ts";
import { createStart, StartUnknown } from "./requests.ts";
import type { StartRequest } from "./requests.ts";
import { singleItem } from "./schedule.ts";

// @lat: [[stripe#Payment route selection]]
export function startProvider(
  ctx: StripeContext,
): StartProvider<StripeAuthenticationAction, StripeFailure> {
  const { db, tables, stripe } = ctx;
  return {
    route: Effect.fnUntraced(function* (tx, customer, forceCheckout) {
      const link = yield* customerMapping(tx, tables, customer.id);
      if (forceCheckout && Option.isSome(link))
        return { ...link.value, route: "checkout" } as const;
      return {
        resolve: Effect.gen(function* () {
          const owner = Option.isSome(link)
            ? link.value
            : yield* createAndBind(db, tables, stripe, customer);
          if (!forceCheckout) {
            const preference = yield* paymentPreference(stripe, owner.providerId);
            if (preference.default_source === undefined)
              return yield* invalidResponse(owner.providerId, "default_source");
            if (preference.card && preference.default_source === null)
              return { ...owner, route: "direct" } as const;
          }
          return { ...owner, route: "checkout" } as const;
        }),
      };
    }),
    reserveStart: Effect.fnUntraced(function* (tx, terms, route, destinations, obligations) {
      // @lat: [[stripe#Currency changes]]
      if (
        obligations.some(
          (row) =>
            row.billingInterval !== null && row.planVersion?.priceCurrency !== terms.currency,
        )
      )
        return yield* new SubscriptionConflict({ selectionId: terms.selectionId });
      const binding = yield* tx.insert(
        tables.synza_stripe_subscription,
        {
          paymentRoute: route.route,
          stripeCustomerMappingId: route.mappingId,
        },
        { id: terms.selectionId },
      );
      const start = { ...terms, customerRef: route.providerId, route: route.route };
      const payment = createPayment(stripe, start, destinations);
      return executeStart(ctx, startEvidence(ctx, terms, binding, payment));
    }),
    inspectStart: Effect.fnUntraced(function* (tx, terms) {
      return executeStart(ctx, yield* inspect(tx, ctx, terms));
    }),
  };
}

interface StartEvidence {
  readonly terms: SubscriptionTerms;
  readonly binding: SynzaStripeSubscription;
  readonly verified: VerifiedStart;
  readonly event: StartEvent | undefined;
}

// @lat: [[stripe#Remote execution and local acceptance]]
const executeStart = Effect.fnUntraced(function* (
  ctx: StripeContext,
  verification: Effect.Effect<StartEvidence, StripeFailure>,
) {
  const evidence = yield* verification;
  return yield* billingTransaction(ctx.db, (tx) => recordStart(ctx, tx, evidence));
});

// @lat: [[storage#Acceptance composition]]
export const recordStart = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  evidence: StartEvidence,
) {
  const { terms, binding, verified, event } = evidence;
  const position = yield* readStart(ctx, tx, terms, verified.state);
  yield* recordReferences(tx, ctx, binding, verified, position.target.phase, event);
  return yield* acceptStart(ctx, tx, position);
});

// @lat: [[stripe#Operation identity and correlation]]
export const prepareStartEvent = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  event: StartEvent,
  selectionId: string | null | undefined,
  customerRef: string | null,
) {
  const unsupported = () => new UnhandledWebhook({ eventId: event.id, domain: "subscription" });
  if (!selectionId) {
    const links = event.links;
    const byResource = links.sessionId
      ? { stripeCheckoutSessionId: links.sessionId }
      : links.invoiceId
        ? { stripeInvoiceId: links.invoiceId }
        : links.subscriptionId
          ? { stripeSubscriptionId: links.subscriptionId }
          : undefined;
    if (!byResource) return yield* unsupported();
    let rows = yield* tx.all(
      ctx.tables.synza_stripe_subscription.where(byResource).select("id").limit(2),
    );
    if (!rows.length && links.invoiceId && links.subscriptionId) {
      rows = yield* tx.all(
        ctx.tables.synza_stripe_subscription
          .where({ stripeSubscriptionId: links.subscriptionId })
          .select("id")
          .limit(2),
      );
    }
    if (rows.length !== 1) return yield* unsupported();
    selectionId = rows[0].id;
  }
  if (!isSelectionId(selectionId)) return yield* unsupported();
  const terms = yield* selectionTerms(ctx, tx, selectionId);
  return yield* inspect(tx, ctx, terms, event, customerRef);
});

const inspect = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  terms: SubscriptionTerms,
  event?: StartEvent,
  customerRef?: string | null,
) {
  const binding = Option.getOrUndefined(
    yield* tx.one(
      ctx.tables.synza_stripe_subscription.where({ id: terms.selectionId }).include({
        stripeCustomerMapping: ctx.tables.synza_stripe_customer.select(
          "customerId",
          "stripeCustomerId",
        ),
      }),
    ),
  );
  const mapping = binding?.stripeCustomerMapping;
  if (
    !binding ||
    !mapping ||
    mapping.customerId !== terms.customerId ||
    (customerRef !== undefined && customerRef !== mapping.stripeCustomerId)
  )
    return yield* new StartUnknown({ field: "Start ownership", failureCode: "ATTRIBUTION" });
  // An update after activation can carry lifecycle work that Start cannot accept.
  if (event && lifecycleEvent(event) && binding.currentAssignmentId)
    return yield* new UnhandledWebhook({ eventId: event.id, domain: "subscription" });
  // @lat: [[webhookProcessing#Concurrency and ordering]]
  // Order the signed cancellation before discovery. It cannot supply missing payment links.
  if (event?.type === "customer.subscription.deleted") {
    const { subscriptionId } = event.links;
    if (
      !validId(subscriptionId) ||
      (binding.stripeSubscriptionId && binding.stripeSubscriptionId !== subscriptionId)
    )
      return yield* new StartUnknown({ field: "Start references" });
    if (
      Option.isSome(
        yield* tx.one(
          ctx.tables.synza_subscription.where({ id: binding.id, phase: "pending" }).select("id"),
        ),
      )
    )
      yield* tx.update(ctx.tables.synza_stripe_subscription, binding.id, {
        observationRevision: binding.observationRevision + 1,
      });
  }
  const recovery = recoverPayment(ctx.stripe, terms, binding, mapping.stripeCustomerId, event);
  return startEvidence(ctx, terms, binding, recovery, event);
});

function lifecycleEvent(event: StartEvent) {
  return (
    !!event.session ||
    [
      "customer.subscription.updated",
      "customer.subscription.paused",
      "customer.subscription.resumed",
      "customer.subscription.deleted",
    ].includes(event.type)
  );
}

// @lat: [[stripe#Remote execution and local acceptance]]
const createPayment = Effect.fnUntraced(function* (
  stripe: Stripe,
  start: StartRequest,
  destinations?: CheckoutDestinations,
) {
  const resource = yield* createStart(stripe, start, destinations);
  if (resource === null) return closed;
  return yield* verifyPayment(stripe, start, resource, "creation");
});

// @lat: [[stripe#Operation identity and correlation]]
const recoverPayment = Effect.fnUntraced(function* (
  stripe: Stripe,
  terms: SubscriptionTerms,
  binding: SynzaStripeSubscription,
  customerRef: string,
  event?: StartEvent,
) {
  const sessionId = event?.links.sessionId ?? binding.stripeCheckoutSessionId ?? undefined;
  const subscriptionId = event?.links.subscriptionId ?? binding.stripeSubscriptionId ?? undefined;
  const invoiceId = event?.links.invoiceId ?? binding.stripeInvoiceId ?? undefined;
  if (
    (binding.paymentRoute === "direct" && sessionId !== undefined) ||
    (binding.stripeCheckoutSessionId && binding.stripeCheckoutSessionId !== sessionId) ||
    (binding.stripeSubscriptionId && binding.stripeSubscriptionId !== subscriptionId) ||
    (binding.stripeInvoiceId && binding.stripeInvoiceId !== invoiceId) ||
    [subscriptionId, sessionId, invoiceId].some((value) => value !== undefined && !validId(value))
  )
    return yield* new StartUnknown({ field: "Start references", failureCode: "ATTRIBUTION" });
  const start: StripeStart = {
    ...terms,
    customerRef,
    route: binding.paymentRoute,
    sessionId,
    subscriptionId,
    invoiceId,
    retainedSessionId: binding.stripeCheckoutSessionId,
    event,
  };
  // Session settlement is historical evidence. Verify the current Subscription separately.
  if (start.route === "checkout" && event?.session)
    return yield* verifyCheckout(stripe, start, event.session);

  if (invoiceId && !subscriptionId && !sessionId) {
    const invoice = yield* retrieveInvoice(stripe, invoiceId, !!event);
    const parent = invoice?.parent?.subscription_details;
    const original = parent && id(parent.subscription);
    if (!validId(original) || !matchesCreation(invoice, start, original))
      return yield* new StartUnknown({ field: "retained Invoice" });
    const linked = { ...start, subscriptionId: original };
    const resource = yield* findStart(stripe, linked, "terms");
    return yield* verifyPayment(stripe, linked, resource, "recovery", invoice);
  }
  const resource = yield* findStart(stripe, start, event ? "invoice" : "payment");
  return yield* verifyPayment(stripe, start, resource, "recovery");
});

// @lat: [[stripe#Verification by operation]]
const startEvidence = Effect.fnUntraced(function* (
  ctx: StripeContext,
  terms: SubscriptionTerms,
  binding: SynzaStripeSubscription,
  verification: Effect.Effect<VerifiedStart, StripeFailure>,
  event?: StartEvent,
) {
  const verified = yield* verification.pipe(
    Effect.mapError((error) =>
      error instanceof StartUnknown ? error : readFailure(error, "Start verification"),
    ),
    // @lat: [[stripe#Verification by operation]]
    // A failed component does not undo verified ownership or complete a delivery.
    Effect.tapError((error) => {
      if (
        !error.blocksActivation &&
        (!error.subscriptionId || error.subscriptionId === binding.stripeSubscriptionId) &&
        (!error.sessionId || error.sessionId === binding.stripeCheckoutSessionId) &&
        (!error.invoiceId || error.invoiceId === binding.stripeInvoiceId)
      )
        return Effect.void;
      return billingTransaction(ctx.db, (tx) => recordReferences(tx, ctx, binding, error));
    }),
  );
  return { terms, binding, verified, event } satisfies StartEvidence;
});

// @lat: [[stripe#Operation identity and correlation]]
const recordReferences = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  binding: SynzaStripeSubscription,
  evidence: VerifiedStart | StartUnknown,
  phase?: SubscriptionWithVersion["phase"],
  event?: StartEvent,
) {
  const table = ctx.tables.synza_stripe_subscription;
  if (
    evidence instanceof StartUnknown &&
    Option.isNone(
      yield* tx.one(
        ctx.tables.synza_subscription.where({ id: binding.id, phase: "pending" }).select("id"),
      ),
    )
  )
    return;
  const current = Option.getOrUndefined(yield* tx.one(table.where({ id: binding.id })));
  if (
    !current ||
    current.stripeCustomerMappingId !== binding.stripeCustomerMappingId ||
    current.paymentRoute !== binding.paymentRoute ||
    (current.currentAssignmentId && current.currentAssignmentId !== binding.id)
  )
    return yield* new StartUnknown({ field: "Start binding" });
  // A command can activate while the delivery reads Stripe. Recheck with the receipt.
  if (event && lifecycleEvent(event) && current.currentAssignmentId)
    return yield* new UnhandledWebhook({ eventId: event.id, domain: "subscription" });
  const changes: Partial<typeof current> = {};
  for (const [field, value] of [
    ["stripeSubscriptionId", evidence.subscriptionId],
    ["stripeCheckoutSessionId", evidence.sessionId],
  ] as const) {
    if (!value || value === current[field]) continue;
    // The empty predicate also protects concurrent first claims by another selection.
    if (
      current[field] ||
      Option.isSome(yield* tx.one(table.where({ [field]: value }).select("id")))
    )
      return yield* new StartUnknown({ field });
    changes[field] = value;
  }
  if (evidence.invoiceId && evidence.invoiceId !== current.stripeInvoiceId) {
    yield* checkInvoiceClaim(ctx, tx, current.stripeInvoiceId, evidence.invoiceId);
    changes.stripeInvoiceId = evidence.invoiceId;
  }
  // @lat: [[webhookProcessing#Concurrency and ordering]]
  // Only activation depends on the old observation. Retain independent links on failure.
  if (phase === "pending" && "state" in evidence && evidence.state.status === "active") {
    if (current.observationRevision !== binding.observationRevision)
      return yield* new StartUnknown({ field: "superseded Start" });
    changes.currentAssignmentId = binding.id;
    changes.status = "active";
    Object.assign(changes, evidence.assignment);
  } else if (!current.currentAssignmentId && evidence.blocksActivation) {
    changes.observationRevision = current.observationRevision + 1;
  }
  if (Object.keys(changes).length) yield* tx.update(table, binding.id, changes);
});

const isSelectionId = Schema.is(Schema.String.check(Schema.isUUID()));

interface Links {
  readonly subscriptionId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly invoiceId?: string | undefined;
}

export interface StartEvent {
  readonly id: string;
  readonly type: string;
  readonly links: Links;
  readonly session: typeof settledSession.Type | undefined;
}

interface StripeStart extends Links, StartRequest {
  readonly event?: StartEvent | undefined;
  readonly retainedSessionId?: string | null;
}

interface VerifiedStart extends Links {
  readonly blocksActivation?: boolean;
  readonly state: SubscriptionPaymentState<StripeAuthenticationAction>;
  readonly assignment?: Pick<
    SynzaStripeSubscription,
    "stripeSubscriptionItemId" | "currentPeriodStartAt" | "currentPeriodEndAt"
  >;
}

// @lat: [[stripe#Verification by operation]]
const verifyPayment = Effect.fnUntraced(function* (
  stripe: Stripe,
  expected: StripeStart,
  resource: Stripe.Subscription | Stripe.Checkout.Session,
  origin: "creation" | "recovery",
  retained?: Stripe.Invoice,
) {
  if (!validId(resource?.id)) return yield* new StartUnknown({ field: "Start identity" });
  if (expected.route === "direct" && resource.object === "subscription")
    return yield* verifySubscription(stripe, expected, resource, origin, retained);
  if (expected.route === "checkout" && resource.object === "checkout.session")
    return yield* verifyCheckout(stripe, expected, resource);
  return yield* new StartUnknown({ field: "Start route" });
});

// @lat: [[stripe#Verification by operation]]
const verifyCheckout = Effect.fnUntraced(function* (
  stripe: Stripe,
  start: StripeStart,
  session: Stripe.Checkout.Session | typeof settledSession.Type,
) {
  const sessionId = session.id;
  if (
    session.mode !== "subscription" ||
    id(session.customer) !== start.customerRef ||
    (start.sessionId && start.sessionId !== sessionId) ||
    (session.client_reference_id !== start.selectionId &&
      !(start.retainedSessionId === sessionId && session.client_reference_id == null))
  )
    return yield* new StartUnknown({ field: "Checkout binding" });
  const subscriptionId = id(session.subscription);
  const invoiceId = id(session.invoice) ?? start.invoiceId;
  if (
    (start.subscriptionId && start.subscriptionId !== subscriptionId) ||
    (start.invoiceId && start.invoiceId !== invoiceId) ||
    (invoiceId !== undefined && !validId(invoiceId))
  )
    return yield* new StartUnknown({ field: "Checkout links", sessionId });
  if (session.status === "open" || session.status === "expired") {
    if (subscriptionId || invoiceId || session.payment_status === "paid")
      return yield* new StartUnknown({ field: "uncompleted Checkout", sessionId });
    if (session.status === "expired") return { sessionId, state: closed.state };
    if (start.event || !("url" in session)) return { sessionId, state: pending };
    const url = paymentUrl(session.url);
    const { success_url: successUrl, cancel_url: cancelUrl } = session;
    if (!url || !successUrl || !cancelUrl)
      return { sessionId, state: { status: "payment_required" } } as const;
    return {
      sessionId,
      state: { status: "checkout", url, destinations: { successUrl, cancelUrl } },
    } as const;
  }
  if (session.status !== "complete" || !validId(subscriptionId))
    return yield* new StartUnknown({ field: "Checkout completion", sessionId });
  if (session.payment_status === "unpaid") return { sessionId, state: pending };
  if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required")
    return yield* new StartUnknown({ field: "Checkout settlement", sessionId });
  const subscription = yield* retrieveSubscription(stripe, subscriptionId, "terms").pipe(
    Effect.mapError((cause) => readFailure(cause, "Checkout Subscription", { sessionId })),
  );
  return yield* verifySubscription(
    stripe,
    { ...start, sessionId, subscriptionId, invoiceId },
    subscription,
  );
});

// @lat: [[stripe#Verification by operation]]
const verifySubscription = Effect.fnUntraced(function* (
  stripe: Stripe,
  start: StripeStart,
  subscription: Stripe.Subscription,
  origin: "creation" | "recovery" = "recovery",
  retained?: Stripe.Invoice,
) {
  const { sessionId, customerRef } = start;
  if (
    subscription?.object !== "subscription" ||
    !validId(subscription.id) ||
    (start.subscriptionId && start.subscriptionId !== subscription.id) ||
    id(subscription.customer) !== customerRef ||
    subscription.metadata?.synza_subscription_id !== start.selectionId
  )
    return yield* new StartUnknown({ field: "Subscription binding", sessionId });
  const { status } = subscription;
  const item = singleItem(subscription, start);
  if (!item || !validId(item.id))
    return yield* new StartUnknown({
      sessionId,
      field: "Subscription terms",
      blocksActivation: true,
    });
  const links = {
    sessionId,
    subscriptionId: subscription.id,
    blocksActivation: status !== "active",
  };
  const period = itemPeriod(item);
  if (!period)
    return yield* new StartUnknown({
      ...links,
      field: "Subscription period",
      blocksActivation: true,
    });
  if (start.event?.type === "customer.subscription.deleted")
    return yield* new StartUnknown({
      ...links,
      field: "Start termination",
      blocksActivation: true,
    });
  const terms = {
    ...links,
    assignment: { stripeSubscriptionItemId: item.id, ...period },
  };
  if (status === "incomplete_expired" && start.route === "direct") {
    if (start.event?.type === "invoice.paid")
      return yield* new StartUnknown({ field: "payment after expiry" });
    // Expiry cannot resolve contradictory payment or creation Invoice evidence.
    const latest = subscription.latest_invoice;
    const invoice = retained ?? (typeof latest === "object" ? latest : null);
    if (
      (start.invoiceId && latest && id(latest) !== start.invoiceId) ||
      (invoice && (invoice.status === "paid" || !matchesCreation(invoice, start, subscription.id)))
    )
      return yield* new StartUnknown({ ...links, field: "expired Start Invoice" });
    return { ...terms, invoiceId: invoice?.id, state: closed.state, blocksActivation: false };
  }
  if (
    (status !== "active" && status !== "incomplete") ||
    subscription.cancel_at !== null ||
    subscription.cancel_at_period_end !== false
  )
    return yield* new StartUnknown({
      ...links,
      field: "Subscription status",
      blocksActivation: true,
    });
  const state = links.blocksActivation ? pending : active;
  if (start.route === "checkout") {
    const latest = subscription.latest_invoice;
    let invoiceId = start.invoiceId;
    if (typeof latest === "object" && latest?.billing_reason === "subscription_create") {
      if (!matchesCreation(latest, start, subscription.id))
        return yield* new StartUnknown({ ...links, field: "Checkout creation Invoice" });
      invoiceId = latest.id;
    }
    return { ...terms, invoiceId, state };
  }

  const invoice =
    retained ??
    (yield* creationInvoice(stripe, subscription, start.invoiceId, origin, !!start.event).pipe(
      Effect.mapError((cause) => readFailure(cause, "creation Invoice", links)),
    ));
  if (!retained && !matchesCreation(invoice, start, subscription.id))
    return yield* new StartUnknown({ ...links, field: "creation Invoice binding" });
  const verified = { ...terms, invoiceId: invoice.id };
  if (invoice.status === "paid") return { ...verified, state };
  if (invoice.status !== "open" && invoice.status !== "draft")
    return yield* new StartUnknown({ ...links, invoiceId: invoice.id, field: "Invoice status" });
  if (start.event) return { ...verified, state: pending };
  const payment = yield* resolveInvoicePayment(stripe, invoice, customerRef).pipe(
    Effect.mapError((cause) =>
      readFailure(cause, "Invoice payment", { ...links, invoiceId: invoice.id }),
    ),
  );
  return { ...verified, state: payment };
});

function matchesCreation(invoice: Stripe.Invoice, start: StripeStart, subscriptionId: string) {
  const parent = invoice.parent?.subscription_details;
  const selection = parent?.metadata?.synza_subscription_id;
  return (
    invoice.object === "invoice" &&
    validId(invoice.id) &&
    (!start.invoiceId || start.invoiceId === invoice.id) &&
    invoice.billing_reason === "subscription_create" &&
    invoice.parent?.type === "subscription_details" &&
    !!parent &&
    id(parent.subscription) === subscriptionId &&
    (selection === undefined || selection === start.selectionId) &&
    invoice.currency === start.currency &&
    id(invoice.customer) === start.customerRef
  );
}

const active = { status: "active" } as const;
const pending = { status: "pending" } as const;
const closed = { state: { status: "closed" } } as const;

const reference = Schema.Union([Schema.String, Schema.Struct({ id: Schema.String })]);
const settledSession = Schema.Struct({
  object: Schema.Literal("checkout.session"),
  mode: Schema.Literal("subscription"),
  id: Schema.String,
  customer: reference,
  status: Schema.Literal("complete"),
  payment_status: Schema.Literals(["paid", "no_payment_required"]),
  subscription: reference,
  invoice: Schema.NullOr(reference),
  client_reference_id: Schema.NullOr(Schema.String),
});
export const isSettledSession = Schema.is(settledSession);

// @lat: [[boundaries#Failures and diagnostics]]
function readFailure(
  cause: StripeFailure,
  field: string,
  links: Links & { blocksActivation?: boolean } = {},
) {
  return new StartUnknown({
    ...links,
    field,
    failureCode: cause._tag === "StripeReadFailed" ? "PROVIDER_READ" : "INVALID_EVIDENCE",
    cause: Redacted.make(cause),
  });
}
