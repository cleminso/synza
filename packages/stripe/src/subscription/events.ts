/* Route signed events to the original Start or the bound assignment. */
import { Effect, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { billingTransaction } from "synza/provider";
import type { Notify } from "synza/provider";

import type { SynzaStripeSubscription, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";
import type { StripeContext } from "#setup/context.ts";
import { validId } from "#setup/read.ts";
import { processWebhook, UnhandledWebhook } from "#webhook/processing.ts";
import type { Delivery } from "#webhook/verification.ts";

import {
  acceptObservation,
  loadBinding,
  resolveCurrentAssignment,
  validBinding,
} from "./lifecycle.ts";
import type { CurrentAssignment } from "./lifecycle.ts";
import { invalidEvidence, unresolved } from "./requests.ts";
import { acceptPayment, reconcile, verifySession } from "./start.ts";
import { observeSubscription } from "./verification.ts";

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
export const subscriptionEvent = Effect.fnUntraced(function* (
  ctx: StripeContext,
  event: Delivery,
  resourceId: string,
  notify: Notify,
) {
  const outcome = yield* processWebhook(ctx.db, ctx.tables, event, resourceId, {
    read: readSubscription(ctx, event, resourceId),
    accept: (tx, payment) => acceptSubscription(tx, ctx, payment),
  });
  if (Option.isNone(outcome)) return;
  if (outcome.value.changed) yield* notify({ changed: outcome.value.changed });
  if (outcome.value.unfinished) return yield* outcome.value.unfinished;
});

const metadata = Schema.optionalKey(
  Schema.NullOr(Schema.Struct({ synza_subscription_id: Schema.optionalKey(Schema.String) })),
);
const reference = Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString));
const snapshot = Schema.Struct({
  id: Schema.NonEmptyString,
  mode: Schema.optionalKey(Schema.String),
  object: Schema.String,
  customer: Schema.NonEmptyString,
  metadata,
  client_reference_id: reference,
  subscription: reference,
  released_subscription: reference,
  invoice: reference,
  billing_reason: reference,
  currency: reference,
  status: reference,
  status_transitions: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ finalized_at: Schema.optionalKey(Schema.NullOr(Schema.Int)) })),
  ),
  payment_status: reference,
  parent: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        type: Schema.Literal("subscription_details"),
        subscription_details: Schema.Struct({ subscription: Schema.NonEmptyString, metadata }),
      }),
    ),
  ),
});
type SubscriptionSnapshot = typeof snapshot.Type;
const decode = Schema.decodeUnknownOption(snapshot);
const uuid = Schema.is(Schema.String.check(Schema.isUUID()));

// @lat: [[stripe#Operation identity and correlation]]
export const readSubscription = Effect.fnUntraced(function* (
  ctx: StripeContext,
  event: Delivery,
  resourceId: string,
) {
  const input = Option.getOrUndefined(decode(event.data.object));
  if (!input) return yield* invalidEvidence(resourceId, "event references");
  const { key, selection, subscription, invoiceId } = yield* eventReferences(input, event.id);
  const sessionId = key.stripeCheckoutSessionId;
  const pendingUpdate =
    event.type === "customer.subscription.pending_update_applied"
      ? ("applied" as const)
      : event.type === "customer.subscription.pending_update_expired"
        ? ("expired" as const)
        : undefined;
  const bindings = ctx.tables.synza_stripe_subscription;
  const startEvent =
    !!sessionId ||
    input.billing_reason === "subscription_create" ||
    event.type === "customer.subscription.created";
  const retained = yield* ctx.db.all(
    bindings
      .where(key)
      .include({
        ...(startEvent && {
          stripeCustomerMapping: ctx.tables.synza_stripe_customer.select(
            "customerId",
            "stripeCustomerId",
          ),
        }),
        replacement: ctx.tables.synza_subscription.select("id", "phase", "timing", "boundaryAt"),
      })
      .limit(2),
  );
  const bound = retained[0];
  // @lat: [[stripe#Verification by operation#Lifecycle changes]]
  if (retained.length === 1 && bound?.currentAssignmentId && subscription) {
    const observation = yield* observeSubscription(
      ctx.stripe,
      { ...bound, stripeSubscriptionId: subscription, stripeCustomerId: input.customer },
      bound.stripeSubscriptionScheduleId ||
        input.object === "subscription_schedule" ||
        bound.replacement?.timing === "periodEnd"
        ? ["schedule"]
        : bound.replacementSubscriptionId
          ? ["latest_invoice"]
          : [],
    );
    return {
      bound,
      observation,
      executedKey:
        event.type === "customer.subscription.updated" || input.object === "subscription_schedule"
          ? event.request?.idempotency_key
          : undefined,
      mappingId: bound.stripeCustomerMappingId,
      input,
      pendingUpdate,
    };
  }
  if (input.object === "subscription_schedule")
    return yield* new UnhandledWebhook({ eventId: event.id, domain: "subscription_schedule" });
  if (pendingUpdate)
    return yield* new UnhandledWebhook({ eventId: event.id, domain: "subscription" });
  if (invoiceId && input.billing_reason !== "subscription_create")
    return yield* new UnhandledWebhook({ eventId: event.id, domain: "invoice" });
  const origin = bound?.id ?? selection;
  if (!uuid(origin) || retained.length > 1 || (selection != null && selection !== origin))
    return yield* unresolved(resourceId, "event attribution");
  const retainedStart = startEvent && bound;
  if (retainedStart && !validBinding(retainedStart))
    return yield* unresolved(origin, "Start binding");
  const binding = retainedStart || (yield* loadBinding(ctx.db, ctx.tables, origin));
  const customer = binding.stripeCustomerMapping.stripeCustomerId;
  if (
    customer !== input.customer ||
    (sessionId && binding.paymentRoute !== "checkout") ||
    (binding.stripeSubscriptionId && subscription && binding.stripeSubscriptionId !== subscription)
  )
    return yield* unresolved(resourceId, "event owner");
  // Settled signed Sessions establish payment, never current Subscription eligibility.
  if (
    sessionId &&
    input.status === "complete" &&
    (input.payment_status === "paid" || input.payment_status === "no_payment_required") &&
    subscription &&
    input.invoice !== undefined
  ) {
    const evidence = yield* verifySession(
      ctx.stripe,
      { ...input, client_reference_id: selection ?? null },
      origin,
      customer,
      binding.stripeCheckoutSessionId,
    );
    return {
      selectionId: origin,
      mappingId: binding.stripeCustomerMappingId,
      revision: binding.observationRevision,
      evidence,
    };
  }
  const payment = yield* reconcile(ctx, binding, sessionId, subscription ?? undefined, invoiceId);
  // Keep verified attribution, but leave settlement and receipt completion for redelivery.
  if ("failure" in payment.evidence && payment.evidence.failure) {
    if (!binding.stripeSubscriptionId)
      yield* billingTransaction(ctx.db, (tx) => acceptPayment(tx, ctx.tables, payment));
    return yield* payment.evidence.failure;
  }
  const { links } = payment.evidence;
  if (sessionId && links.stripeCheckoutSessionId !== sessionId)
    return yield* unresolved(resourceId, "event Session");

  if (subscription && links.stripeSubscriptionId !== subscription)
    return yield* unresolved(resourceId, "event Subscription");

  const expectedInvoice = sessionId ? input.invoice : invoiceId;
  if (expectedInvoice && links.stripeInvoiceId !== expectedInvoice)
    return yield* unresolved(resourceId, "event Invoice");

  return payment;
});

export const acceptSubscription = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: Pick<StripeContext, "tables" | "catalog">,
  payment: Effect.Success<ReturnType<typeof readSubscription>>,
) {
  if ("bound" in payment) {
    const { bound, observation, input, pendingUpdate } = payment;
    const current = yield* resolveCurrentAssignment(tx, ctx.tables, bound, observation);
    const links = yield* verifyEventLinks(tx, ctx.tables, current, input, pendingUpdate);

    return yield* acceptObservation(tx, ctx, current, observation, {
      executedKey: payment.executedKey,
      configured:
        input.object === "subscription_schedule" &&
        current.pendingId &&
        payment.executedKey === `configure:${current.pendingId}`
          ? input.id
          : undefined,
      released:
        input.object === "subscription_schedule" &&
        input.status === "released" &&
        input.released_subscription === current.binding.stripeSubscriptionId
          ? input.id
          : undefined,
      stripeInvoiceId: links.stripeInvoiceId,
      voidedTarget:
        input.object === "invoice" &&
        input.billing_reason === "subscription_update" &&
        input.status === "void" &&
        input.status_transitions?.finalized_at
          ? input.parent?.subscription_details.metadata?.synza_subscription_id
          : undefined,
      unfinished:
        links.unfinished ??
        (!current.pendingId &&
        input.billing_reason === "subscription_update" &&
        observation.sub.pending_update
          ? unresolved(bound.id, "pending update")
          : undefined),
    });
  }
  const { changed } = yield* acceptPayment(tx, ctx.tables, payment);
  return { changed, owner: undefined, unfinished: undefined };
});

// @lat: [[stripe#Operation identity and correlation]]
const verifyEventLinks = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeContext["tables"],
  { binding, assignment, pendingId }: CurrentAssignment,
  input: SubscriptionSnapshot,
  pendingUpdate: "applied" | "expired" | undefined,
) {
  if (pendingUpdate) {
    const selection = input.metadata?.synza_subscription_id;
    if (selection === pendingId && binding.replacement?.timing === "immediate") return {};
    if (uuid(selection)) {
      const known = yield* matchesAssignment(
        tx,
        tables,
        assignment,
        binding,
        selection,
        pendingUpdate,
      );
      if (known) return {};
    }
    return { unfinished: unresolved(binding.id, "pending update") };
  }

  if (input.object === "subscription" || input.object === "subscription_schedule") return {};
  const session = input.object === "checkout.session";
  if (
    session &&
    (binding.paymentRoute !== "checkout" ||
      binding.stripeCheckoutSessionId !== input.id ||
      (input.client_reference_id != null && input.client_reference_id !== binding.id))
  )
    return { unfinished: unresolved(input.id, "Checkout attribution") };

  if (
    session &&
    (input.status !== "complete" ||
      (input.payment_status !== "paid" && input.payment_status !== "no_payment_required"))
  )
    return { unfinished: unresolved(input.id, "Checkout settlement") };

  const invoiceId = session ? input.invoice : input.id;
  if (!invoiceId) return {};
  if (!validId(invoiceId)) return { unfinished: invalidEvidence(input.id, "Invoice ID") };
  const linked = yield* tx.all(
    tables.synza_stripe_subscription.where({ stripeInvoiceId: invoiceId }).select("id").limit(2),
  );
  if (
    !session &&
    (input.billing_reason === "subscription_cycle" ||
      input.billing_reason === "subscription_update") &&
    !linked.length
  )
    return {};
  const selection = input.parent?.subscription_details.metadata?.synza_subscription_id;
  if (
    !session &&
    (input.billing_reason !== "subscription_create" ||
      (selection != null && selection !== binding.id))
  )
    return { unfinished: unresolved(invoiceId, "Invoice attribution") };
  if (linked.length === 1 && linked[0]?.id === binding.id) return {};
  if (
    !linked.length &&
    !binding.stripeInvoiceId &&
    binding.paymentRoute === "checkout" &&
    (binding.currentAssignmentId === binding.id || selection === binding.id || session)
  )
    return { stripeInvoiceId: invoiceId };
  return { unfinished: unresolved(invoiceId, "Invoice attribution") };
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
const matchesAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeContext["tables"],
  assignment: SynzaSubscription,
  binding: SynzaStripeSubscription,
  selection: string,
  outcome: "applied" | "expired",
) {
  // Expiry can name the source. Application must name an immediate replacement.
  // Stop at the original Start: its source can be a Free assignment.
  const versions = new Map<string, string>();
  let current = assignment;
  while (true) {
    if (current.id === selection) return outcome === "expired" || current.timing === "immediate";
    if (versions.has(current.id)) return false;
    versions.set(current.id, current.planVersionId);
    if (current.id === binding.id) break;
    if (!current.sourceAssignmentId || !current.activatedAt) return false;

    const prior = yield* tx.one(
      tables.synza_subscription.where({
        id: current.sourceAssignmentId,
        customerId: assignment.customerId,
        phase: "accepted",
        endedAt: current.activatedAt,
      }),
    );
    if (Option.isNone(prior)) return false;
    current = prior.value;
  }

  if (outcome !== "expired" || binding.replacementSubscriptionId) return false;

  // A closed cycle identifies its agreement, not whether the cycle applied or was withdrawn.
  const cycle = yield* tx.one(
    tables.synza_subscription
      .where({
        id: selection,
        customerId: assignment.customerId,
        phase: "closed",
        timing: "periodEnd",
      })
      .select("sourceAssignmentId", "planVersionId"),
  );
  return (
    Option.isSome(cycle) &&
    cycle.value.sourceAssignmentId !== null &&
    versions.get(cycle.value.sourceAssignmentId) === cycle.value.planVersionId
  );
});

const eventReferences = Effect.fnUntraced(function* (input: SubscriptionSnapshot, eventId: string) {
  if (input.object === "subscription_schedule") {
    const subscription = input.subscription ?? input.released_subscription;
    if (!subscription)
      return yield* new UnhandledWebhook({ eventId, domain: "subscription_schedule" });
    return { key: { stripeSubscriptionId: subscription }, subscription };
  }
  if (input.object === "checkout.session")
    return {
      key: { stripeCheckoutSessionId: input.id },
      selection: input.client_reference_id,
      subscription: input.subscription,
    };
  if (input.object === "invoice") {
    const parent = input.parent?.subscription_details;
    if (!parent) return yield* new UnhandledWebhook({ eventId, domain: "invoice" });
    if (input.subscription && input.subscription !== parent.subscription)
      return yield* unresolved(input.id, "Invoice Subscription");
    return {
      key: { stripeSubscriptionId: parent.subscription },
      invoiceId: input.id,
      selection: parent.metadata?.synza_subscription_id,
      subscription: parent.subscription,
    };
  }
  return {
    key: { stripeSubscriptionId: input.id },
    selection: input.metadata?.synza_subscription_id,
    subscription: input.id,
  };
});
