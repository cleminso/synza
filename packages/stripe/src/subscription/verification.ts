/* Verify the original Start against current Stripe terms and route-specific settlement. */
import { Effect, Redacted, Schema } from "effect";
import type Stripe from "stripe";

import type { CheckoutDestinations, StartState, StripeAuthenticationAction } from "synza/provider";

import { resolveInvoicePayment } from "#invoice/payment.ts";
import type { StripeContext } from "#setup/context.ts";
import { id, paymentUrl, validId } from "#setup/read.ts";

import { itemPeriod } from "./agreement.ts";
import {
  creationInvoice,
  findStart,
  retrieveInvoice,
  retrieveSession,
  retrieveSubscription,
} from "./discovery.ts";
import { createStart, StartUnknown } from "./requests.ts";
import { singleItem } from "./schedule.ts";

export { StartUnknown };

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

export interface StripeStart extends Links {
  readonly terminated?: boolean;
  readonly selectionId: string;
  readonly customerRef: string;
  readonly priceId: string;
  readonly currency: string;
  readonly route: "direct" | "checkout";
}

export interface VerifiedStart extends Links {
  readonly blocksActivation?: boolean;
  readonly state: StartState<StripeAuthenticationAction>;
  readonly itemId?: string | undefined;
  readonly periodStart?: Date | undefined;
  readonly periodEnd?: Date | undefined;
}

// @lat: [[stripe#Verification by operation]]
export const verifyStart = Effect.fnUntraced(function* (
  { stripe }: StripeContext,
  start: StripeStart,
  input: {
    readonly create?: { readonly destinations?: CheckoutDestinations | undefined } | undefined;
    readonly event?: StartEvent | undefined;
  },
): Effect.fn.Return<VerifiedStart, StartUnknown | Effect.Error<ReturnType<typeof findStart>>> {
  const { create, event } = input;
  const direct = start.route === "direct";
  const expected = yield* references(start, event);
  if (create && (event || expected.subscriptionId || expected.sessionId || expected.invoiceId))
    return yield* new StartUnknown({ field: "existing Start" });
  // Settlement is historical evidence. Read current applied terms separately.
  if (!direct && event?.session)
    return yield* verifyCheckout(stripe, expected, event.session, true, start.sessionId);
  let retained: Stripe.Invoice | undefined;
  if (expected.invoiceId && !expected.subscriptionId && !expected.sessionId) {
    retained = yield* retrieveInvoice(stripe, expected.invoiceId, !!event);
    const parent = retained?.parent?.subscription_details;
    const subscriptionId = parent && id(parent.subscription);
    if (!validId(subscriptionId) || !matchesCreation(retained, expected, subscriptionId))
      return yield* new StartUnknown({ field: "retained Invoice" });
    expected.subscriptionId = subscriptionId;
  }
  const resource = create
    ? yield* createStart(stripe, start, create.destinations)
    : direct && expected.subscriptionId
      ? yield* retrieveSubscription(
          stripe,
          expected.subscriptionId,
          retained ? "terms" : event ? "invoice" : "payment",
        )
      : expected.sessionId
        ? yield* retrieveSession(stripe, expected.sessionId)
        : yield* findStart(stripe, expected);
  if (resource === null && create) return closed;
  if (!validId(resource?.id)) return yield* new StartUnknown({ field: "Start identity" });
  if (direct && resource.object === "subscription") {
    const verified = yield* verifySubscription(stripe, expected, resource, {
      creating: !!create,
      webhook: !!event,
      retained,
    });
    if (verified.state.status === "closed" && event?.type === "invoice.paid")
      return yield* new StartUnknown({ field: "payment after expiry" });
    return verified;
  }
  if (direct || resource.object !== "checkout.session")
    return yield* new StartUnknown({ field: "Start route" });
  return yield* verifyCheckout(stripe, expected, resource, !!event, start.sessionId);
});

// @lat: [[stripe#Verification by operation]]
const verifyCheckout = Effect.fnUntraced(function* (
  stripe: Stripe,
  start: StripeStart,
  session: Stripe.Checkout.Session | typeof settledSession.Type,
  webhook: boolean,
  retainedSessionId?: string,
) {
  const sessionId = session.id;
  if (
    session.mode !== "subscription" ||
    id(session.customer) !== start.customerRef ||
    (start.sessionId && start.sessionId !== sessionId) ||
    (session.client_reference_id !== start.selectionId &&
      !(retainedSessionId === sessionId && session.client_reference_id == null))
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
    if (webhook || !("url" in session)) return { sessionId, state: pending };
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
    Effect.mapError(
      (cause) =>
        new StartUnknown({
          sessionId,
          field: "Checkout Subscription",
          cause: Redacted.make(cause),
        }),
    ),
  );
  return yield* verifySubscription(
    stripe,
    { ...start, sessionId, subscriptionId, invoiceId },
    subscription,
    { creating: false, webhook },
  );
});

// @lat: [[stripe#Verification by operation]]
const verifySubscription = Effect.fnUntraced(function* (
  stripe: Stripe,
  start: StripeStart,
  subscription: Stripe.Subscription,
  {
    creating,
    webhook,
    retained,
  }: { creating: boolean; webhook: boolean; retained?: Stripe.Invoice | undefined },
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
  if (start.terminated)
    return yield* new StartUnknown({
      ...links,
      field: "Start termination",
      blocksActivation: true,
    });
  const terms = {
    ...links,
    itemId: item.id,
    periodStart: period.currentPeriodStartAt,
    periodEnd: period.currentPeriodEndAt,
  };
  if (status === "incomplete_expired" && start.route === "direct") {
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
    subscription.cancel_at != null ||
    subscription.cancel_at_period_end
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
    (yield* creationInvoice(stripe, subscription, start.invoiceId, creating, webhook).pipe(
      Effect.mapError(
        (cause) =>
          new StartUnknown({ ...links, field: "creation Invoice", cause: Redacted.make(cause) }),
      ),
    ));
  if (!matchesCreation(invoice, start, subscription.id))
    return yield* new StartUnknown({ ...links, field: "creation Invoice binding" });
  const verified = { ...terms, invoiceId: invoice.id };
  if (invoice.status === "paid") return { ...verified, state };
  if (invoice.status !== "open" && invoice.status !== "draft")
    return yield* new StartUnknown({ ...links, invoiceId: invoice.id, field: "Invoice status" });
  if (webhook) return { ...verified, state: pending };
  const payment = yield* resolveInvoicePayment(stripe, invoice, customerRef).pipe(
    Effect.mapError(
      (cause) =>
        new StartUnknown({
          ...links,
          invoiceId: invoice.id,
          field: "Invoice payment",
          cause: Redacted.make(cause),
        }),
    ),
  );
  return { ...verified, state: invoiceState(payment) };
});

export function invoiceState(payment: Effect.Success<ReturnType<typeof resolveInvoicePayment>>) {
  switch (payment._tag) {
    case "Authentication":
      return { status: "authentication", action: payment.requiredAction } as const;
    case "HostedInvoice":
      return { status: "invoice", url: payment.paymentUrl, invoice: payment.invoice } as const;
    case "Pending":
      return pending;
    case "FinalizationFailed":
      return { status: "pending", reason: payment.reason } as const;
    case "NoContinuation":
      return { status: "payment_required" } as const;
  }
}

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

// @lat: [[stripe#Operation identity and correlation]]
const references = Effect.fnUntraced(function* (start: StripeStart, event?: StartEvent) {
  const { subscriptionId, sessionId, invoiceId } = { ...start, ...event?.links };
  if (
    (start.route === "direct" && sessionId !== undefined) ||
    (start.sessionId && start.sessionId !== sessionId) ||
    (start.subscriptionId && start.subscriptionId !== subscriptionId) ||
    (start.invoiceId && start.invoiceId !== invoiceId) ||
    [subscriptionId, sessionId, invoiceId].some((value) => value !== undefined && !validId(value))
  )
    return yield* new StartUnknown({ field: "Start references" });
  return {
    ...start,
    sessionId,
    subscriptionId,
    invoiceId,
    terminated: event?.type === "customer.subscription.deleted",
  };
});
