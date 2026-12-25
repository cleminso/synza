/* Reserve one Stripe route and verify the same Start for commands and signed deliveries. */
import { Effect, Option, Redacted, Schema } from "effect";
import type { RowOf } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import {
  acceptStart,
  billingTransaction,
  readStart,
  reserveStart,
  resolveTerms,
  PaymentRequired,
  SubscriptionConflict,
} from "synza/provider";
import type {
  CheckoutDestinations,
  PaymentInteraction,
  StartProvider,
  PricedSubscription,
  StripeAuthenticationAction,
} from "synza/provider";

import { createAndBind, customerMapping } from "#customer/provider.ts";
import { resolveInvoicePayment } from "#invoice/payment.ts";
import type { SynzaCustomer, SynzaStripeSubscription } from "#jazz/bindings/jazz.generated.ts";
import { paymentPreference } from "#payment-method/route.ts";
import type { StripeContext } from "#setup/context.ts";
import { withPrimaryFailure } from "#setup/error.ts";
import type { StripeFailure } from "#setup/error.ts";
import { id, paymentUrl, invalidResponse, validId } from "#setup/read.ts";
import { UnhandledWebhook } from "#webhook/processing.ts";

import { checkInvoiceClaim, itemPeriod } from "./agreement.ts";
import { creationInvoice, findStart, retrieveInvoice, retrieveSubscription } from "./discovery.ts";
import { createStart, StartUnknown } from "./requests.ts";
import { singleItem } from "./schedule.ts";

// @lat: [[stripe#Payment route selection]]
export function startProvider(
  ctx: StripeContext,
): StartProvider<StripeAuthenticationAction, StripeFailure> {
  const { db, tables, stripe } = ctx;
  return Effect.fnUntraced(
    function* (customer, source, price, pendingId, forceCheckout, destinations, reportChange) {
      const route =
        pendingId !== undefined ? undefined : yield* resolveRoute(ctx, customer, forceCheckout);
      const work = yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          const reservation = yield* reserveStart(ctx, tx, customer.id, source, price, pendingId);
          if (reservation.kind === "accepted") return reservation;
          const { row } = reservation;
          const selection = { row, price };
          if (reservation.kind === "continue") return yield* readBinding(tx, ctx, selection);
          // @lat: [[stripe#Currency changes]]
          if (
            reservation.obligations.some(
              (row) =>
                row.billingInterval !== null && row.planVersion?.priceCurrency !== price.currency,
            )
          )
            return yield* new SubscriptionConflict({ selectionId: row.id });
          if (
            !route ||
            !Option.contains(yield* customerMapping(tx, tables, customer.id), route.owner)
          )
            return yield* new SubscriptionConflict({ selectionId: row.id });
          if (route.method === "checkout" && !destinations) return yield* new PaymentRequired({});
          const binding = yield* tx.insert(
            tables.synza_stripe_subscription,
            {
              paymentRoute: route.method,
              stripeCustomerMappingId: route.owner.mappingId,
            },
            { id: row.id },
          );
          return {
            kind: "created",
            selection,
            binding: {
              ...binding,
              stripeCustomerMapping: {
                id: route.owner.mappingId,
                synzaCustomerId: customer.id,
                stripeCustomerId: route.owner.providerCustomerId,
              },
            },
          } as const;
        }),
      );
      if (work.kind === "accepted") return "accepted" as const;
      const evidence = yield* resolveStart(ctx, work, destinations);
      const { status, occurrences } = yield* billingTransaction(db, (tx) =>
        recordStart(ctx, tx, evidence),
      );
      if (occurrences.length) yield* reportChange(occurrences);
      if (status === "active") return "accepted" as const;
      if (status === "closed")
        return yield* evidence.verified.refused
          ? new SubscriptionConflict({ selectionId: evidence.binding.id })
          : new PaymentRequired({});
      return yield* interaction(stripe, evidence.verified);
    },
  );
}

const resolveRoute = Effect.fnUntraced(function* (
  ctx: StripeContext,
  customer: SynzaCustomer,
  forceCheckout: boolean,
) {
  const link = yield* customerMapping(ctx.db, ctx.tables, customer.id);
  const owner = Option.isSome(link) ? link.value : yield* createAndBind(ctx, customer);
  if (!forceCheckout) {
    const preference = yield* paymentPreference(ctx.stripe, owner.providerCustomerId);
    if (preference.default_source === undefined)
      return yield* invalidResponse(owner.providerCustomerId, "default_source");
    if (preference.card && preference.default_source === null)
      return { owner, method: "direct" } as const;
  }
  return { owner, method: "checkout" } as const;
});

type Binding = RowOf<ReturnType<typeof startBindings>>;
export type StartBinding = Binding & {
  readonly stripeCustomerMapping: NonNullable<Binding["stripeCustomerMapping"]>;
};

interface StartEvidence {
  readonly selection: PricedSubscription;
  readonly binding: StartBinding;
  readonly verified: VerifiedStart;
  readonly event: StartEvent | undefined;
}

// @lat: [[storage#Acceptance composition]]
export const recordStart = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  { selection, binding, verified, event }: StartEvidence,
) {
  const decision = yield* readStart(ctx, tx, selection, verified);
  yield* recordReferences(tx, ctx, binding, verified, decision.kind === "activate", event);
  return yield* acceptStart(ctx, tx, decision);
});

// @lat: [[stripe#Verification by operation]]
const interaction = Effect.fnUntraced(function* (
  stripe: Stripe,
  { invoice, session }: VerifiedStart,
): Effect.fn.Return<PaymentInteraction<StripeAuthenticationAction>, StartUnknown> {
  if (invoice)
    return yield* resolveInvoicePayment(stripe, invoice.resource, invoice.stripeCustomerId).pipe(
      Effect.mapError((cause) => readFailure(cause, "Invoice payment")),
    );
  if (!session) return pending;
  const url = paymentUrl(session.url);
  const { success_url: successUrl, cancel_url: cancelUrl } = session;
  if (!url || !successUrl || !cancelUrl) return { status: "payment_required" };
  return { status: "checkout", url, destinations: { successUrl, cancelUrl } };
});

// @lat: [[stripe#Operation identity and correlation]]
export const prepareStartEvent = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  event: StartEvent,
  selectionId: string | null | undefined,
  stripeCustomerId: string | null,
) {
  const unsupported = () => new UnhandledWebhook({ eventId: event.id, domain: "subscription" });
  if (!selectionId) {
    const links = event.links;
    const byResource = links.sessionId
      ? { stripeCheckoutSessionId: links.sessionId }
      : links.stripeInvoiceId
        ? { stripeStartInvoiceId: links.stripeInvoiceId }
        : links.stripeSubscriptionId
          ? { stripeSubscriptionId: links.stripeSubscriptionId }
          : undefined;
    if (!byResource) return yield* unsupported();
    let rows = yield* tx.all(
      ctx.tables.synza_stripe_subscription.where(byResource).select("id").limit(2),
    );
    if (!rows.length && links.stripeInvoiceId && links.stripeSubscriptionId) {
      rows = yield* tx.all(
        ctx.tables.synza_stripe_subscription
          .where({ stripeSubscriptionId: links.stripeSubscriptionId })
          .select("id")
          .limit(2),
      );
    }
    if (rows.length !== 1) return yield* unsupported();
    selectionId = rows[0].id;
  }
  if (!isSelectionId(selectionId)) return yield* unsupported();
  const selection = yield* resolveTerms(ctx, tx, selectionId);
  return { start: yield* readBinding(tx, ctx, selection, event, stripeCustomerId) };
});

function startBindings({ tables }: StripeContext, selectionId: string) {
  return tables.synza_stripe_subscription.where({ id: selectionId }).include({
    stripeCustomerMapping: tables.synza_stripe_customer.select(
      "synzaCustomerId",
      "stripeCustomerId",
    ),
  });
}

function hasCustomerMapping(binding: Binding): binding is StartBinding {
  return binding.stripeCustomerMapping !== null;
}

const readBinding = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  selection: PricedSubscription,
  event?: StartEvent,
  stripeCustomerId?: string | null,
) {
  const binding = Option.getOrUndefined(yield* tx.one(startBindings(ctx, selection.row.id)));
  if (
    !binding ||
    !hasCustomerMapping(binding) ||
    binding.stripeCustomerMapping.synzaCustomerId !== selection.row.synzaCustomerId ||
    (stripeCustomerId !== undefined &&
      stripeCustomerId !== binding.stripeCustomerMapping.stripeCustomerId)
  )
    return yield* new StartUnknown({ field: "Start ownership", failureCode: "ATTRIBUTION" });
  // An update after activation can carry lifecycle work that Start cannot accept.
  if (event && lifecycleEvent(event) && binding.currentAssignmentId)
    return yield* new UnhandledWebhook({ eventId: event.id, domain: "subscription" });
  // @lat: [[webhookProcessing#Concurrency and ordering]]
  // Order the signed cancellation before discovery. It cannot supply missing payment links.
  if (event?.type === "customer.subscription.deleted") {
    const { stripeSubscriptionId } = event.links;
    if (
      !validId(stripeSubscriptionId) ||
      (binding.stripeSubscriptionId && binding.stripeSubscriptionId !== stripeSubscriptionId)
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
  return {
    kind: "continue",
    selection,
    binding,
    event,
  } as const;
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
  start: StripeStart,
  destinations?: CheckoutDestinations,
) {
  const resource = yield* createStart(stripe, start.binding, start.selection.price, destinations);
  if (resource === null) return { payment: "closed", applied: false, refused: true } as const;
  return yield* verifyPayment(stripe, start, resource, "creation");
});

// @lat: [[stripe#Operation identity and correlation]]
const recoverPayment = Effect.fnUntraced(function* (
  stripe: Stripe,
  { selection, binding, event }: StripeStart,
) {
  const sessionId = event?.links.sessionId ?? binding.stripeCheckoutSessionId ?? undefined;
  const stripeSubscriptionId =
    event?.links.stripeSubscriptionId ?? binding.stripeSubscriptionId ?? undefined;
  const stripeInvoiceId = event?.links.stripeInvoiceId ?? binding.stripeStartInvoiceId ?? undefined;
  if (
    (binding.paymentRoute === "direct" && sessionId !== undefined) ||
    (binding.stripeCheckoutSessionId && binding.stripeCheckoutSessionId !== sessionId) ||
    (binding.stripeSubscriptionId && binding.stripeSubscriptionId !== stripeSubscriptionId) ||
    (binding.stripeStartInvoiceId && binding.stripeStartInvoiceId !== stripeInvoiceId) ||
    [stripeSubscriptionId, sessionId, stripeInvoiceId].some(
      (value) => value !== undefined && !validId(value),
    )
  )
    return yield* new StartUnknown({ field: "Start references", failureCode: "ATTRIBUTION" });
  const start: StripeStart = {
    selection,
    binding,
    sessionId,
    stripeSubscriptionId,
    stripeInvoiceId,
    event,
  };
  // Session settlement is historical evidence. Verify the current Subscription separately.
  if (start.binding.paymentRoute === "checkout" && event?.session)
    return yield* verifyCheckout(stripe, start, event.session);

  if (stripeInvoiceId && !stripeSubscriptionId && !sessionId) {
    const invoice = yield* retrieveInvoice(stripe, stripeInvoiceId, !!event);
    const parent = invoice?.parent?.subscription_details;
    const original = parent && id(parent.subscription);
    if (!validId(original) || !matchesCreation(invoice, start, original))
      return yield* new StartUnknown({ field: "retained Invoice" });
    const linked = { ...start, stripeSubscriptionId: original };
    const resource = yield* findStart(stripe, linked, "terms");
    return yield* verifyPayment(stripe, linked, resource, "recovery", invoice);
  }
  const resource = yield* findStart(stripe, start, event ? "invoice" : "payment");
  return yield* verifyPayment(stripe, start, resource, "recovery");
});

// @lat: [[stripe#Verification by operation]]
export const resolveStart = Effect.fnUntraced(function* (
  ctx: StripeContext,
  start: StripeStart & { readonly kind: "created" | "continue" },
  destinations?: CheckoutDestinations,
) {
  const { selection, binding, event } = start;
  const verification: Effect.Effect<VerifiedStart, StripeFailure> =
    start.kind === "created"
      ? createPayment(ctx.stripe, start, destinations)
      : recoverPayment(ctx.stripe, start);
  const verified = yield* verification.pipe(
    Effect.mapError((error) =>
      error instanceof StartUnknown ? error : readFailure(error, "Start verification"),
    ),
    // @lat: [[stripe#Verification by operation]]
    // A failed component does not undo verified ownership or complete a delivery.
    Effect.tapError((error) => {
      if (
        !error.blocksActivation &&
        (!error.stripeSubscriptionId ||
          error.stripeSubscriptionId === binding.stripeSubscriptionId) &&
        (!error.sessionId || error.sessionId === binding.stripeCheckoutSessionId) &&
        (!error.stripeInvoiceId || error.stripeInvoiceId === binding.stripeStartInvoiceId)
      )
        return Effect.void;
      return withPrimaryFailure(
        error,
        billingTransaction(ctx.db, (tx) => recordReferences(tx, ctx, binding, error)),
      );
    }),
  );
  return { selection, binding, verified, event } satisfies StartEvidence;
});

// @lat: [[stripe#Operation identity and correlation]]
const recordReferences = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  binding: StartBinding,
  evidence: VerifiedStart | StartUnknown,
  activated = false,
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
  const current = Option.getOrUndefined(yield* tx.one(startBindings(ctx, binding.id)));
  if (
    !current ||
    current.stripeCustomerMappingId !== binding.stripeCustomerMappingId ||
    current.stripeCustomerMapping?.synzaCustomerId !==
      binding.stripeCustomerMapping.synzaCustomerId ||
    current.stripeCustomerMapping.stripeCustomerId !==
      binding.stripeCustomerMapping.stripeCustomerId ||
    current.paymentRoute !== binding.paymentRoute ||
    (current.currentAssignmentId && current.currentAssignmentId !== binding.id)
  )
    return yield* new StartUnknown({ field: "Start binding" });
  // A command can activate while the delivery reads Stripe. Recheck with the receipt.
  if (event && lifecycleEvent(event) && current.currentAssignmentId)
    return yield* new UnhandledWebhook({ eventId: event.id, domain: "subscription" });
  const changes: Partial<SynzaStripeSubscription> = {};
  for (const [field, value] of [
    ["stripeSubscriptionId", evidence.stripeSubscriptionId],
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
  if (evidence.stripeInvoiceId) {
    yield* checkInvoiceClaim(ctx, tx, current, evidence.stripeInvoiceId);
    if (evidence.stripeInvoiceId !== current.stripeStartInvoiceId)
      changes.stripeStartInvoiceId = evidence.stripeInvoiceId;
  }
  // @lat: [[webhookProcessing#Concurrency and ordering]]
  // Only activation depends on the old observation. Retain independent links on failure.
  if (activated && !(evidence instanceof StartUnknown)) {
    if (current.observationRevision !== binding.observationRevision)
      return yield* new StartUnknown({ field: "superseded Start" });
    changes.currentAssignmentId = binding.id;
    changes.status = "active";
    Object.assign(changes, evidence.item);
  } else if (!current.currentAssignmentId && evidence.blocksActivation) {
    changes.observationRevision = current.observationRevision + 1;
  }
  if (Object.keys(changes).length) yield* tx.update(table, binding.id, changes);
});

const isSelectionId = Schema.is(Schema.String.check(Schema.isUUID()));

interface Links {
  readonly stripeSubscriptionId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly stripeInvoiceId?: string | undefined;
}

export interface StartEvent {
  readonly id: string;
  readonly type: string;
  readonly links: Links;
  readonly session: typeof settledSession.Type | undefined;
}

interface StripeStart extends Links {
  readonly binding: StartBinding;
  readonly selection: PricedSubscription;
  readonly event?: StartEvent | undefined;
}

interface VerifiedStart extends Links {
  readonly blocksActivation?: boolean;
  readonly payment: "satisfied" | "open" | "closed";
  readonly applied: boolean;
  readonly refused?: boolean;
  readonly invoice?: { readonly resource: Stripe.Invoice; readonly stripeCustomerId: string };
  readonly session?: Stripe.Checkout.Session;
  readonly item?: Pick<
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
  if (expected.binding.paymentRoute === "direct" && resource.object === "subscription")
    return yield* verifySubscription(stripe, expected, resource, origin, retained);
  if (expected.binding.paymentRoute === "checkout" && resource.object === "checkout.session")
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
    id(session.customer) !== start.binding.stripeCustomerMapping.stripeCustomerId ||
    (start.sessionId && start.sessionId !== sessionId) ||
    (session.client_reference_id !== start.binding.id &&
      !(start.binding.stripeCheckoutSessionId === sessionId && session.client_reference_id == null))
  )
    return yield* new StartUnknown({ field: "Checkout binding" });
  const stripeSubscriptionId = id(session.subscription);
  const stripeInvoiceId = id(session.invoice) ?? start.stripeInvoiceId;
  if (
    (start.stripeSubscriptionId && start.stripeSubscriptionId !== stripeSubscriptionId) ||
    (start.stripeInvoiceId && start.stripeInvoiceId !== stripeInvoiceId) ||
    (stripeInvoiceId !== undefined && !validId(stripeInvoiceId))
  )
    return yield* new StartUnknown({ field: "Checkout links", sessionId });
  if (session.status === "open" || session.status === "expired") {
    if (stripeSubscriptionId || stripeInvoiceId || session.payment_status === "paid")
      return yield* new StartUnknown({ field: "uncompleted Checkout", sessionId });
    if (session.status === "expired")
      return { sessionId, payment: "closed", applied: false } as const;
    if (start.event || !("url" in session))
      return { sessionId, payment: "open", applied: false } as const;
    return { sessionId, payment: "open", applied: false, session } as const;
  }
  if (session.status !== "complete" || !validId(stripeSubscriptionId))
    return yield* new StartUnknown({ field: "Checkout completion", sessionId });
  if (session.payment_status === "unpaid")
    return { sessionId, payment: "open", applied: false } as const;
  if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required")
    return yield* new StartUnknown({ field: "Checkout settlement", sessionId });
  const subscription = yield* retrieveSubscription(stripe, stripeSubscriptionId, "terms").pipe(
    Effect.mapError((cause) => readFailure(cause, "Checkout Subscription", { sessionId })),
  );
  return yield* verifySubscription(
    stripe,
    { ...start, sessionId, stripeSubscriptionId, stripeInvoiceId },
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
  const { sessionId } = start;
  const stripeCustomerId = start.binding.stripeCustomerMapping.stripeCustomerId;
  if (
    subscription?.object !== "subscription" ||
    !validId(subscription.id) ||
    (start.stripeSubscriptionId && start.stripeSubscriptionId !== subscription.id) ||
    id(subscription.customer) !== stripeCustomerId ||
    subscription.metadata?.synza_subscription_id !== start.binding.id
  )
    return yield* new StartUnknown({ field: "Subscription binding", sessionId });
  const { status } = subscription;
  const item = singleItem(subscription, start.selection.price);
  if (!item || !validId(item.id))
    return yield* new StartUnknown({
      sessionId,
      field: "Subscription terms",
      blocksActivation: true,
    });
  const links = {
    sessionId,
    stripeSubscriptionId: subscription.id,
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
    item: { stripeSubscriptionItemId: item.id, ...period },
  };
  if (status === "incomplete_expired" && start.binding.paymentRoute === "direct") {
    if (start.event?.type === "invoice.paid")
      return yield* new StartUnknown({ field: "payment after expiry" });
    // Expiry cannot resolve contradictory payment or creation Invoice evidence.
    const latest = subscription.latest_invoice;
    const invoice = retained ?? (typeof latest === "object" ? latest : null);
    if (
      (start.stripeInvoiceId && latest && id(latest) !== start.stripeInvoiceId) ||
      (invoice && (invoice.status === "paid" || !matchesCreation(invoice, start, subscription.id)))
    )
      return yield* new StartUnknown({ ...links, field: "expired Start Invoice" });
    return {
      ...terms,
      stripeInvoiceId: invoice?.id,
      payment: "closed",
      applied: false,
      blocksActivation: false,
    } as const;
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
  const applied = status === "active";
  if (start.binding.paymentRoute === "checkout") {
    const latest = subscription.latest_invoice;
    let stripeInvoiceId = start.stripeInvoiceId;
    if (typeof latest === "object" && latest?.billing_reason === "subscription_create") {
      if (!matchesCreation(latest, start, subscription.id))
        return yield* new StartUnknown({ ...links, field: "Checkout creation Invoice" });
      stripeInvoiceId = latest.id;
    }
    return { ...terms, stripeInvoiceId, payment: "satisfied", applied } as const;
  }

  const invoice =
    retained ??
    (yield* creationInvoice(
      stripe,
      subscription,
      start.stripeInvoiceId,
      origin,
      !!start.event,
    ).pipe(Effect.mapError((cause) => readFailure(cause, "creation Invoice", links))));
  if (!retained && !matchesCreation(invoice, start, subscription.id))
    return yield* new StartUnknown({ ...links, field: "creation Invoice binding" });
  const verified = { ...terms, stripeInvoiceId: invoice.id };
  if (invoice.status === "paid") return { ...verified, payment: "satisfied", applied } as const;
  if (invoice.status !== "open" && invoice.status !== "draft")
    return yield* new StartUnknown({
      ...links,
      stripeInvoiceId: invoice.id,
      field: "Invoice status",
    });
  if (start.event) return { ...verified, payment: "open", applied } as const;
  return {
    ...verified,
    payment: "open",
    applied,
    invoice: { resource: invoice, stripeCustomerId },
  } as const;
});

function matchesCreation(
  invoice: Stripe.Invoice,
  start: StripeStart,
  stripeSubscriptionId: string,
) {
  const parent = invoice.parent?.subscription_details;
  const selection = parent?.metadata?.synza_subscription_id;
  return (
    invoice.object === "invoice" &&
    validId(invoice.id) &&
    (!start.stripeInvoiceId || start.stripeInvoiceId === invoice.id) &&
    invoice.billing_reason === "subscription_create" &&
    invoice.parent?.type === "subscription_details" &&
    !!parent &&
    id(parent.subscription) === stripeSubscriptionId &&
    (selection === undefined || selection === start.binding.id) &&
    invoice.currency === start.selection.price.currency &&
    id(invoice.customer) === start.binding.stripeCustomerMapping.stripeCustomerId
  );
}

const pending = { status: "pending" } as const;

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
