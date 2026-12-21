/* Execute or reconcile the original Direct or Checkout Start and accept its payment once. */
import { Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { acceptStart, billingTransaction } from "synza/provider";
import type {
  CustomerAssociation,
  StartRoute,
  CheckoutDestinations,
  SubscriptionProvider,
} from "synza/provider";

import { resolveInvoicePayment } from "#invoice/payment.ts";
import type {
  app,
  SynzaStripeSubscription,
  SynzaSubscriptionPhase,
} from "#jazz/bindings/jazz.generated.ts";
import type { StripeAuthenticationAction } from "#payment-method/authentication.ts";
import type { StripeContext } from "#setup/context.ts";
import { options } from "#setup/protocol.ts";
import { id, paymentUrl, read, validId } from "#setup/read.ts";

import { loadBinding } from "./lifecycle.ts";
import type { StartBinding } from "./lifecycle.ts";
import {
  dispatch,
  StaleObservation,
  invalidEvidence,
  uniqueMatch,
  unresolved,
} from "./requests.ts";
import { appliedTerms, verifyAppliedTerms } from "./verification.ts";

export function starts(
  ctx: StripeContext,
): Pick<SubscriptionProvider<StripeAuthenticationAction>, "bindStart" | "continueStart"> {
  const { tables } = ctx;
  const bindings = tables.synza_stripe_subscription;
  return {
    // @lat: [[stripe#Remote execution and local acceptance]]
    bindStart: Effect.fnUntraced(function* (tx, selectionId, owner, priceId, route) {
      yield* tx.insert(
        bindings,
        { stripeCustomerMappingId: owner.mappingId, paymentRoute: route.route },
        { id: selectionId },
      );
      return execute(ctx, createStart(ctx, selectionId, owner, priceId, route));
    }),
    continueStart: Effect.fnUntraced(function* (tx, selectionId, customerId) {
      const binding = yield* loadBinding(tx, tables, selectionId);
      if (binding.stripeCustomerMapping.customerId !== customerId)
        return yield* unresolved(selectionId, "Customer");
      return execute(ctx, reconcile(ctx, binding));
    }),
  };
}
type StartEvidence = Effect.Success<ReturnType<typeof verifySession | typeof verifyDirect>>;
type Evidence = {
  readonly selectionId: string;
  readonly mappingId: string;
  readonly revision: number;
  readonly requestedPriceId?: string;
  readonly evidence: StartEvidence | null;
};

const execute = Effect.fnUntraced(function* (
  ctx: StripeContext,
  read: Effect.Effect<Evidence, { readonly _tag: string }>,
) {
  const payment = yield* read;
  const { evidence, selectionId } = payment;
  // @lat: [[stripe#Verification by operation]]
  const interaction =
    evidence?.status === "open" && "invoice" in evidence
      ? yield* Effect.result(
          resolveInvoicePayment(ctx.stripe, evidence.invoice, evidence.stripeCustomerId).pipe(
            Effect.catchTag("InvalidStripeResponse", () =>
              invalidEvidence(selectionId, "Invoice payment"),
            ),
          ),
        )
      : undefined;
  const { decision, changed } = yield* billingTransaction(ctx.db, (tx) =>
    acceptPayment(tx, ctx.tables, payment),
  );
  if (decision === "pending" && evidence && "failure" in evidence && evidence.failure)
    return yield* evidence.failure;
  if (decision === "open" && evidence?.status === "open") {
    if (interaction) {
      const payment = yield* Effect.fromResult(interaction);
      return { outcome: continuation(payment), changed };
    }
    if ("paymentUrl" in evidence) return { outcome: evidence, changed };
  }
  if (decision === "closed") return { outcome: { status: "closed" } as const, changed };
  return {
    outcome: {
      status: decision === "accepted" ? "accepted" : "pending",
      paymentUrl: null,
    } as const,
    changed,
  };
});

const createStart = Effect.fnUntraced(function* (
  { stripe }: StripeContext,
  selectionId: string,
  { mappingId, providerId }: CustomerAssociation,
  stripePriceId: string,
  route: StartRoute,
) {
  const origin = { selectionId, mappingId, revision: 0, requestedPriceId: stripePriceId };
  if (route.route === "checkout") {
    const session = yield* createCheckoutSession(
      stripe,
      selectionId,
      providerId,
      stripePriceId,
      route.destinations,
    );
    if (session === null) return { ...origin, evidence: null };
    const evidence = yield* verifySession(stripe, session, selectionId, providerId, null);
    return { ...origin, evidence };
  }
  const sub = yield* createSubscription(stripe, selectionId, providerId, stripePriceId);
  if (sub === null) return { ...origin, evidence: null };
  const evidence = yield* verifyDirect(stripe, sub, selectionId, providerId, null, null);
  return { ...origin, evidence };
});

export const reconcile = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: StartBinding,
  sessionRef?: string,
  subscriptionRef?: string,
  invoiceRef?: string,
) {
  const {
    id: selectionId,
    stripeCustomerMappingId: mappingId,
    stripeCustomerMapping: { stripeCustomerId: customer },
  } = binding;
  if (binding.paymentRoute === "direct") {
    const sub = yield* readDirect(
      ctx.stripe,
      selectionId,
      customer,
      binding.stripeSubscriptionId ?? subscriptionRef,
    );
    const evidence = yield* verifyDirect(
      ctx.stripe,
      sub,
      selectionId,
      customer,
      binding.stripeSubscriptionId,
      binding.stripeInvoiceId ?? invoiceRef ?? null,
    );
    return { selectionId, mappingId, revision: binding.observationRevision, evidence };
  }
  const session = yield* lookup(
    ctx.stripe,
    customer,
    selectionId,
    binding.stripeCheckoutSessionId ?? sessionRef ?? null,
    binding.stripeSubscriptionId ?? subscriptionRef,
  );
  const evidence = yield* verifySession(
    ctx.stripe,
    session,
    selectionId,
    customer,
    binding.stripeCheckoutSessionId,
  );
  return { selectionId, mappingId, revision: binding.observationRevision, evidence };
});

// @lat: [[subscription#New subscriptions#Activation]]
export const acceptPayment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  { selectionId, mappingId, revision, requestedPriceId, evidence }: Evidence,
) {
  const bindings = tables.synza_stripe_subscription;
  const binding = yield* loadBinding(tx, tables, selectionId);
  const target = Option.getOrUndefined(
    yield* tx.one(
      tables.synza_subscription
        .where({ id: selectionId })
        .include({ planVersion: tables.synza_plan_version.select("priceCurrency") }),
    ),
  );
  if (
    !target?.planVersion?.priceCurrency ||
    !target.billingInterval ||
    !target.billingIntervalCount
  )
    return yield* unresolved(selectionId, "paid terms");

  if (
    target.customerId !== binding.stripeCustomerMapping.customerId ||
    binding.stripeCustomerMappingId !== mappingId
  )
    return yield* unresolved(selectionId, "Customer mapping");

  if (
    target.phase === "accepted"
      ? binding.currentAssignmentId !== selectionId
      : binding.currentAssignmentId !== null
  )
    return yield* unresolved(selectionId, "original selection");

  const references = yield* resolveReferences(tx, tables, binding, target.phase, evidence);
  if (evidence && "priceId" in evidence) {
    if (revision !== binding.observationRevision)
      return yield* new StaleObservation({ reference: selectionId });
    if (
      binding.stripeSubscriptionItemId &&
      binding.stripeSubscriptionItemId !== evidence.observation.stripeSubscriptionItemId
    )
      return yield* unresolved(selectionId, "Subscription item owner");

    // A fresh Start used the captured mapping. Recovery must look it up.
    if (requestedPriceId === undefined) yield* verifyAppliedTerms(tx, tables, target, evidence);
    else if (
      evidence.priceId !== requestedPriceId ||
      evidence.currency !== target.planVersion.priceCurrency
    )
      return yield* invalidEvidence(selectionId, "applied terms");
  }
  const decision = yield* acceptStart(tx, tables, target, evidence ?? { status: "closed" });
  if (decision === "activated" || decision === "restricted") {
    if (evidence?.status !== "settled") return yield* invalidEvidence(selectionId, "settlement");
    if (decision === "activated") {
      yield* tx.update(bindings, selectionId, {
        ...references,
        ...evidence.observation,
        currentAssignmentId: selectionId,
      });
      return { decision: "accepted" as const, changed: target.customerId };
    }
    // @lat: [[webhookProcessing#Concurrency and ordering]]
    // A repeated restriction must invalidate even an older active read begun after the first one.
    yield* tx.update(bindings, selectionId, {
      ...references,
      ...evidence.observation,
      observationRevision: revision + 1,
    });
    return { decision: "pending" as const, changed: undefined };
  }
  if (references) yield* tx.update(bindings, selectionId, references);
  if (decision === "open" && binding.paymentRoute === "checkout" && binding.stripeSubscriptionId)
    return { decision: "pending" as const, changed: undefined };
  return { decision, changed: undefined };
});

// @lat: [[stripe#Operation identity and correlation]]
const resolveReferences = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  binding: SynzaStripeSubscription,
  phase: SynzaSubscriptionPhase,
  evidence: StartEvidence | null,
) {
  const links = evidence?.links;
  const bindings = tables.synza_stripe_subscription;
  let discovered = false;
  for (const field of [
    "stripeCheckoutSessionId",
    "stripeSubscriptionId",
    "stripeInvoiceId",
  ] as const) {
    const reference = links?.[field];
    if (!reference || binding[field] === reference) continue;
    if (binding[field]) return yield* unresolved(binding.id, field);
    const existing = yield* tx.one(bindings.where({ [field]: reference }).select("id"));
    if (Option.isSome(existing)) return yield* unresolved(binding.id, field);
    discovered = true;
  }
  if (phase === "closed" && discovered) return yield* unresolved(binding.id, "closed selection");
  if (
    (!evidence || evidence.status === "closed") &&
    ((binding.stripeSubscriptionId && !links?.stripeSubscriptionId) ||
      (binding.stripeInvoiceId && !links?.stripeInvoiceId) ||
      (!evidence && binding.stripeCheckoutSessionId))
  )
    return yield* unresolved(binding.id, "conflicting closure");
  if (discovered)
    return {
      stripeCheckoutSessionId: links?.stripeCheckoutSessionId ?? binding.stripeCheckoutSessionId,
      stripeSubscriptionId: links?.stripeSubscriptionId ?? binding.stripeSubscriptionId,
      stripeInvoiceId: links?.stripeInvoiceId ?? binding.stripeInvoiceId,
    };
});
export function continuation(payment: Effect.Success<ReturnType<typeof resolveInvoicePayment>>) {
  switch (payment._tag) {
    case "Authentication":
      return {
        status: "interaction_required",
        paymentUrl: null,
        requiredAction: payment.requiredAction,
      } as const;
    case "HostedInvoice":
      return {
        status: "interaction_required",
        paymentUrl: payment.paymentUrl,
        ...(payment.invoice && { invoice: payment.invoice }),
      } as const;
    case "FinalizationFailed":
      return { status: "pending", paymentUrl: null, reason: payment.reason } as const;
    case "Pending":
      return { status: "pending", paymentUrl: null } as const;
    case "NoContinuation":
      return { status: "payment_required" } as const;
  }
}

// @lat: [[stripe#Payment route selection]]
function createSubscription(
  client: Stripe,
  selectionId: string,
  stripeCustomerId: string,
  stripePriceId: string,
) {
  return dispatch(client, selectionId, { price: "items[0][price]" }, (request) =>
    client.subscriptions.create(
      {
        customer: stripeCustomerId,
        metadata: { synza_subscription_id: selectionId },
        items: [{ price: stripePriceId, quantity: 1 }],
        collection_method: "charge_automatically",
        payment_behavior: "allow_incomplete",
        payment_settings: { payment_method_types: ["card"], save_default_payment_method: "off" },
        expand: ["latest_invoice"],
      },
      request,
    ),
  );
}

// @lat: [[stripe#Operation identity and correlation]]
const readDirect = Effect.fnUntraced(function* (
  client: Stripe,
  selectionId: string,
  stripeCustomerId: string,
  subscriptionId: string | undefined,
) {
  if (subscriptionId) {
    const sub = yield* read(subscriptionId, "Subscription", () =>
      client.subscriptions.retrieve(subscriptionId, { expand: ["latest_invoice"] }, options),
    );
    if (sub?.id !== subscriptionId) return yield* unresolved(selectionId, "Subscription ID");
    return sub;
  }
  return yield* uniqueMatch<Stripe.Subscription>(
    selectionId,
    "Subscription",
    (cursor) =>
      client.subscriptions.list(
        {
          customer: stripeCustomerId,
          status: "all",
          expand: ["data.latest_invoice"],
          ...(cursor && { starting_after: cursor }),
        },
        options,
      ),
    (sub) => sub.metadata?.synza_subscription_id === selectionId,
  );
});

// @lat: [[stripe#Verification by operation]]
const verifyDirect = Effect.fnUntraced(function* (
  client: Stripe,
  sub: Stripe.Subscription,
  selectionId: string,
  stripeCustomerId: string,
  knownSubscription: string | null,
  knownInvoice: string | null,
) {
  if (
    sub?.object !== "subscription" ||
    !validId(sub.id) ||
    sub.collection_method !== "charge_automatically"
  )
    return yield* invalidEvidence(selectionId, "Direct Subscription");
  const reference = sub.metadata?.synza_subscription_id;
  if (
    id(sub.customer) !== stripeCustomerId ||
    (knownSubscription && knownSubscription !== sub.id) ||
    (reference !== selectionId && !(knownSubscription && reference === undefined))
  )
    return yield* unresolved(selectionId, "Subscription ownership");
  const creation = yield* Effect.result(creationInvoice(client, sub, knownInvoice));
  if (creation._tag === "Failure") {
    if (creation.failure._tag === "SubscriptionUnresolved") return yield* creation.failure;
    return {
      links: { stripeSubscriptionId: sub.id, stripeInvoiceId: null, stripeCheckoutSessionId: null },
      status: "pending",
      failure: creation.failure,
    } as const;
  }
  const invoice = creation.success;
  if (
    invoice?.object !== "invoice" ||
    !validId(invoice.id) ||
    invoice.billing_reason !== "subscription_create"
  )
    return yield* unresolved(selectionId, "creation Invoice");

  if (id(invoice.customer) !== stripeCustomerId)
    return yield* unresolved(selectionId, "Invoice Customer");

  if (invoice.currency !== sub.currency) return yield* unresolved(selectionId, "Invoice currency");

  const parent = invoice?.parent;
  const details = parent?.subscription_details;
  const origin = details?.metadata?.synza_subscription_id;
  if (
    parent?.type !== "subscription_details" ||
    !details ||
    id(details.subscription) !== sub.id ||
    (origin !== undefined && origin !== selectionId)
  )
    return yield* unresolved(selectionId, "creation Invoice ownership");

  const links = {
    stripeSubscriptionId: sub.id,
    stripeInvoiceId: invoice.id,
    stripeCheckoutSessionId: null,
  };
  if (sub.status === "incomplete_expired" && invoice.status === "void")
    return { links, status: "closed" } as const;
  const terms = yield* appliedTerms(sub, selectionId);
  if (invoice.status === "paid") return { links, status: "settled", ...terms } as const;
  if (invoice.status !== "draft" && invoice.status !== "open")
    return yield* unresolved(selectionId, "collection outcome");
  return { links, status: "open", ...terms, invoice, stripeCustomerId } as const;
});

const creationInvoice = Effect.fnUntraced(function* (
  client: Stripe,
  sub: Stripe.Subscription,
  known: string | null,
) {
  const latest = sub.latest_invoice;
  if (latest && typeof latest !== "string" && latest.billing_reason === "subscription_create") {
    if (known && known !== latest.id) return yield* unresolved(sub.id, "creation Invoice ID");
    return latest;
  }
  const invoiceId = known ?? (typeof latest === "string" ? latest : null);
  if (invoiceId) {
    const invoice = yield* read(invoiceId, "Invoice", () =>
      client.invoices.retrieve(invoiceId, {}, options),
    );
    if (invoice?.id !== invoiceId) return yield* unresolved(sub.id, "Invoice ID");
    if (known || invoice.billing_reason === "subscription_create") return invoice;
  }
  return yield* uniqueMatch<Stripe.Invoice>(
    sub.id,
    "creation Invoice",
    (cursor) =>
      client.invoices.list(
        { subscription: sub.id, ...(cursor && { starting_after: cursor }) },
        options,
      ),
    (invoice) => invoice.billing_reason === "subscription_create",
  );
});
function createCheckoutSession(
  client: Stripe,
  selectionId: string,
  stripeCustomerId: string,
  stripePriceId: string,
  destinations: CheckoutDestinations,
) {
  return dispatch(client, selectionId, { price: "line_items[0][price]" }, (request) =>
    client.checkout.sessions.create(
      {
        mode: "subscription",
        allowed_payment_method_types: ["card"],
        customer: stripeCustomerId,
        client_reference_id: selectionId,
        subscription_data: { metadata: { synza_subscription_id: selectionId } },
        line_items: [{ price: stripePriceId, quantity: 1 }],
        success_url: destinations.successUrl,
        cancel_url: destinations.cancelUrl,
      },
      request,
    ),
  );
}

const lookup = Effect.fnUntraced(function* (
  client: Stripe,
  stripeCustomerId: string,
  selectionId: string,
  sessionId: string | null,
  subscriptionId?: string | null,
) {
  if (sessionId) {
    const session = yield* read(sessionId, "Checkout Session", () =>
      client.checkout.sessions.retrieve(sessionId, {}, options),
    );
    if (session?.id !== sessionId) return yield* unresolved(sessionId, "Session ID");
    return session;
  }
  // @lat: [[stripe#Operation identity and correlation]]
  return yield* uniqueMatch<Stripe.Checkout.Session>(
    selectionId,
    "Session",
    (cursor) =>
      client.checkout.sessions.list(
        {
          ...(subscriptionId ? { subscription: subscriptionId } : { customer: stripeCustomerId }),
          ...(cursor && { starting_after: cursor }),
        },
        options,
      ),
    (item) => item.mode === "subscription" && item.client_reference_id === selectionId,
  );
});

// @lat: [[stripe#Verification by operation]]
export const verifySession = Effect.fnUntraced(function* (
  client: Stripe,
  session: Pick<Stripe.Checkout.Session, "id" | "customer" | "client_reference_id"> &
    Partial<
      Pick<
        Stripe.Checkout.Session,
        "subscription" | "invoice" | "url" | "success_url" | "cancel_url" | "currency"
      >
    > & { object: string; mode?: string; status?: string | null; payment_status?: string | null },
  selectionId: string,
  stripeCustomerId: string,
  knownSession: string | null,
) {
  if (
    session?.object !== "checkout.session" ||
    session.mode !== "subscription" ||
    !validId(session.id)
  )
    return yield* invalidEvidence(selectionId, "Session");
  if (
    id(session.customer) !== stripeCustomerId ||
    (knownSession && knownSession !== session.id) ||
    (session.client_reference_id !== selectionId &&
      !(knownSession && session.client_reference_id === null))
  )
    return yield* unresolved(selectionId, "Session ownership");
  const subscriptionId = id(session.subscription ?? null);
  const invoiceId = id(session.invoice ?? null);
  if (
    (session.subscription !== null && !validId(subscriptionId)) ||
    (session.invoice !== null && !validId(invoiceId))
  )
    return yield* invalidEvidence(selectionId, "Session references");
  const links = {
    stripeCheckoutSessionId: session.id,
    stripeSubscriptionId: subscriptionId,
    stripeInvoiceId: invoiceId,
  };
  if (
    session.status === "expired" &&
    !subscriptionId &&
    !invoiceId &&
    (session.payment_status === "unpaid" || session.payment_status === "no_payment_required")
  )
    return { links, status: "closed" } as const;
  if (
    session.status === "open" &&
    !subscriptionId &&
    (session.payment_status === "unpaid" || session.payment_status === "no_payment_required")
  ) {
    const { success_url: successUrl, cancel_url: cancelUrl } = session;
    return {
      links,
      status: "open",
      paymentUrl: paymentUrl(session.url),
      destinations: successUrl && cancelUrl ? { successUrl, cancelUrl } : null,
    } as const;
  }
  if (session.status !== "complete") return yield* invalidEvidence(selectionId, "Session status");
  if (session.payment_status === "unpaid" && !subscriptionId)
    return { links, status: "pending" } as const;
  if (
    !subscriptionId ||
    (session.payment_status !== "paid" &&
      session.payment_status !== "no_payment_required" &&
      session.payment_status !== "unpaid")
  )
    return yield* invalidEvidence(selectionId, "settlement");
  const sub = yield* read(subscriptionId, "Checkout Subscription", () =>
    client.subscriptions.retrieve(subscriptionId, {}, options),
  );
  const reference = sub?.metadata?.synza_subscription_id;
  if (sub?.object !== "subscription" || sub.collection_method !== "charge_automatically")
    return yield* invalidEvidence(selectionId, "Subscription");
  if (
    sub.id !== subscriptionId ||
    id(sub.customer) !== stripeCustomerId ||
    (reference !== undefined && reference !== selectionId)
  )
    return yield* unresolved(selectionId, "Subscription ownership");
  if (session.payment_status === "unpaid") {
    // Stripe voids the creation Invoice and cannot issue another for incomplete_expired.
    if (sub.status === "incomplete_expired") return { links, status: "closed" } as const;
    return { links, status: "pending" } as const;
  }
  if (session.currency != null && session.currency !== sub.currency)
    return yield* invalidEvidence(selectionId, "Subscription currency");
  const terms = yield* appliedTerms(sub, selectionId);
  return { links, status: "settled", ...terms } as const;
});
