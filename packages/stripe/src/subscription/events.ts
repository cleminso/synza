/* Route verified deliveries by original payment and current agreement ownership. */
import { Effect, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { acceptStart, billingTransaction, SubscriptionUnknown } from "synza/provider";
import type { Notify } from "synza/provider";

import type { StripeContext } from "#setup/context.ts";
import { id, validId } from "#setup/read.ts";
import { processWebhook, UnhandledWebhook } from "#webhook/processing.ts";
import type { Delivery } from "#webhook/verification.ts";

import {
  bindingFor,
  changeTerms,
  checkBinding,
  checkStartInvoice,
  confirmedIntent,
  detachedSchedule,
  mutation,
  observe,
  recordAgreement,
  restrictAgreement,
  terminal,
  instant,
} from "./agreement.ts";
import type { Observation } from "./agreement.ts";
import { recordChange, scheduledTerms, verifyChange } from "./change.ts";
import { retrieveSubscription } from "./discovery.ts";
import { endTerms, verifyEnd } from "./end.ts";
import { prepareStartEvent } from "./provider.ts";
import { recordUpgrade, verifyUpgrade } from "./upgrade.ts";
import { isSettledSession } from "./verification.ts";
import type { StartEvent } from "./verification.ts";

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
export const subscriptionEvent = Effect.fnUntraced(function* (
  ctx: StripeContext,
  event: Delivery,
  resourceId: string,
  notify: Notify,
) {
  const work = subscriptionWork(ctx, event, notify);
  const result = yield* processWebhook(ctx.db, ctx.tables, event, resourceId, work).pipe(
    Effect.tapErrorTag("SubscriptionUnknown", work.restrict),
  );
  if (Option.isSome(result) && result.value.changed)
    yield* notify({ changed: result.value.changed });
});

export function subscriptionWork(ctx: StripeContext, event: Delivery, notify: Notify) {
  // The read and acceptance can both fail. Retain independent evidence only once.
  let loss: ReturnType<typeof restrictAgreement> = Effect.void;
  function restrict() {
    const work = loss;
    loss = Effect.void;
    return work;
  }
  const read = readEvidence(ctx, event, (observation, anchor) => {
    loss = restrictAgreement(ctx, observation, (changed) => notify({ changed }), anchor);
  }).pipe(Effect.tapError(restrict));
  return {
    read,
    restrict,
    accept: Effect.fnUntraced(function* (
      tx: JazzTransaction,
      evidence: Effect.Success<typeof read>,
    ) {
      if ("terms" in evidence) return yield* acceptStart(tx, ctx.tables, evidence);
      if (evidence.obsolete) {
        // @lat: [[stripe#Operation identity and correlation]]
        // The lifecycle effect is obsolete, not the original Start's financial attribution.
        const { binding, invoiceId } = evidence;
        if (invoiceId && !binding.row.stripeInvoiceId) {
          const current = yield* checkBinding(tx, ctx, binding);
          yield* checkStartInvoice(tx, ctx, current, invoiceId);
          yield* tx.update(ctx.tables.synza_stripe_subscription, current.id, {
            stripeInvoiceId: invoiceId,
          });
        }
        return { changed: undefined };
      }
      if (evidence.change || evidence.upgrade) {
        const result = evidence.change
          ? yield* recordChange(tx, ctx, evidence.change, evidence.invoiceId)
          : yield* recordUpgrade(tx, ctx, evidence.upgrade, evidence.invoiceId);
        if (result.outcome === "unknown") return yield* new SubscriptionUnknown();
        return result;
      }
      return yield* recordAgreement(tx, ctx, evidence.observation, {
        ...confirmedIntent(evidence.observation),
        invoiceId: evidence.invoiceId,
        clearChangeId: evidence.clearChangeId,
        detached: evidence.detached,
      });
    }),
  };
}

// @lat: [[stripe#Operation identity and correlation]]
const readEvidence = Effect.fnUntraced(function* (
  ctx: StripeContext,
  event: Delivery,
  retain: (observation: Observation, pendingAnchor?: Date) => void,
) {
  const object = event.data.object;
  const invoice = isLinkedInvoice(object) ? object : undefined;
  const subscription = isSubscription(object) ? object : undefined;
  const schedule = isSchedule(object) ? object : undefined;
  const deleted =
    event.type === "customer.subscription.deleted" && subscription?.status === "canceled";
  const session =
    (event.type === "checkout.session.completed" ||
      event.type === "checkout.session.async_payment_succeeded") &&
    isSettledSession(object)
      ? object
      : undefined;
  const parent = invoice?.parent.subscription_details;
  const creation = invoice?.billing_reason === "subscription_create";
  const invoiceId = creation
    ? invoice.id
    : session
      ? (id(session.invoice) ?? undefined)
      : undefined;
  const reference =
    subscription?.id ??
    (schedule && id(schedule.subscription ?? schedule.released_subscription ?? null)) ??
    (parent && id(parent.subscription)) ??
    (session && id(session.subscription));
  const checkout =
    event.type.startsWith("checkout.session.") && isCheckout(object) ? object : undefined;
  const customerRef = id(
    subscription?.customer ?? schedule?.customer ?? invoice?.customer ?? checkout?.customer ?? null,
  );
  const unsupported = () =>
    new UnhandledWebhook({
      eventId: event.id,
      domain: invoice ? "invoice" : schedule ? "subscription_schedule" : "subscription",
    });
  const work = yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      if (reference && validId(reference)) {
        const binding = yield* bindingFor(tx, ctx, { stripeSubscriptionId: reference });
        if (binding) {
          if (customerRef !== binding.customerRef) return yield* unsupported();
          // The accepted Start proves the original terms. Current terms can reflect End or termination.
          if (session) {
            const { row } = binding;
            if (
              row.paymentRoute !== "checkout" ||
              !validId(session.id) ||
              session.id !== row.stripeCheckoutSessionId ||
              (session.client_reference_id !== null && session.client_reference_id !== row.id) ||
              (session.invoice !== null &&
                (!validId(invoiceId) || (row.stripeInvoiceId && invoiceId !== row.stripeInvoiceId)))
            )
              return yield* unsupported();
          }
          return {
            binding,
            scheduled:
              binding.row.stripeSubscriptionScheduleId &&
              !binding.row.replacementSubscriptionId &&
              !deleted
                ? yield* Effect.result(
                    Effect.gen(function* () {
                      const target = yield* scheduledTerms(tx, ctx, binding);
                      const pending = mutation(binding.row.pendingMutation);
                      if (pending?.action === "cancel" || pending?.action === "resume") {
                        const terms = yield* endTerms(tx, ctx, binding, target);
                        return { target, end: { action: pending.action, terms } };
                      }
                      return { target, end: undefined };
                    }),
                  )
                : undefined,
            // Only replacement work depends on Price attribution. Keep the owned binding usable.
            replacement:
              binding.row.replacementSubscriptionId && !deleted
                ? yield* Effect.result(
                    changeTerms(tx, ctx, binding, binding.row.replacementSubscriptionId),
                  )
                : undefined,
          };
        }
      }
      const start = (links: StartEvent["links"], selectionId?: string | null) =>
        prepareStartEvent(
          tx,
          ctx,
          { id: event.id, type: event.type, session, links },
          selectionId,
          customerRef,
        );
      if (creation && reference)
        return yield* start(
          { invoiceId: invoice.id, subscriptionId: reference },
          parent?.metadata?.synza_subscription_id,
        );
      if (
        subscription &&
        (deleted ||
          [
            "customer.subscription.created",
            "customer.subscription.updated",
            "customer.subscription.paused",
          ].includes(event.type)) &&
        hasStartMetadata(object)
      )
        return yield* start(
          { subscriptionId: subscription.id },
          object.metadata?.synza_subscription_id,
        );
      if (checkout) return yield* start({ sessionId: checkout.id }, checkout.client_reference_id);
      return yield* unsupported();
    }),
  );
  if ("payment" in work) return yield* work.payment;
  const { binding } = work;
  const { row, source } = binding;
  const conflict =
    invoice &&
    (!validId(invoice.id) ||
      (creation
        ? (row.stripeInvoiceId && row.stripeInvoiceId !== invoice.id) ||
          (parent?.metadata?.synza_subscription_id &&
            parent.metadata.synza_subscription_id !== row.id)
        : invoice.id === row.stripeInvoiceId ||
          (invoice.billing_reason !== "subscription_cycle" &&
            invoice.billing_reason !== "subscription_update") ||
          (invoice.id === row.replacementInvoiceId &&
            invoice.billing_reason !== "subscription_update")));
  const replacementEvent =
    event.type === "customer.subscription.pending_update_expired" ||
    event.type === "customer.subscription.pending_update_applied" ||
    invoice?.billing_reason === "subscription_update";
  if (source.endedAt && !(work.replacement && replacementEvent)) {
    if (conflict) return yield* unsupported();
    return { obsolete: true, binding, invoiceId } as const;
  }
  const sub = deleted
    ? undefined
    : yield* retrieveSubscription(
        ctx.stripe,
        binding.subscriptionId,
        work.replacement ? "invoice" : "terms",
      );
  const observation = sub
    ? yield* observe(ctx, binding, sub)
    : terminal(binding, instant(subscription?.ended_at));
  if (source.endedAt && observation.status !== "canceled") return yield* unsupported();
  // @lat: [[webhookProcessing#Receipt and effect acceptance]]
  // An unresolved delivery can still invalidate earlier observations or restrict access.
  retain(observation);
  if (observation.itemFailure) return yield* observation.itemFailure;
  // The creation response is the only ownership proof. Do not supersede its
  // reservation with a routine observation before the attachment checkpoint.
  const attaching =
    mutation(row.pendingMutation)?.action === "attach" && observation.status !== "canceled";
  // A delayed Schedule event can trigger a fresh read of the owned Subscription.
  // Never accept an unowned attachment from the event or from that read.
  const foreign =
    schedule &&
    schedule.id !== row.stripeSubscriptionScheduleId &&
    (sub?.schedule === undefined || id(sub.schedule) !== row.stripeSubscriptionScheduleId);
  if (foreign || attaching || conflict || (observation.incomplete && !work.scheduled))
    return yield* unsupported();
  // @lat: [[webhook#Supported events]]
  if (work.scheduled && sub && observation.status !== "canceled") {
    const { target, end } = yield* Effect.fromResult(work.scheduled);
    const verified = end
      ? yield* verifyEnd(ctx, observation, sub, end.action, end.terms).pipe(
          Effect.mapError(() => unsupported()),
        )
      : undefined;
    if (verified && !verified.appliedId) {
      return {
        obsolete: false,
        observation: { ...verified.current, restore: undefined },
        clearChangeId: target?.target.selectionId,
        invoiceId,
      } as const;
    }
    if (target) {
      const change = yield* verifyChange(
        ctx,
        verified?.current ?? observation,
        sub,
        target,
        verified?.owned?.schedule,
      );
      retain(change.observation);
      return {
        obsolete: false,
        observation: change.observation,
        change,
        invoiceId,
      } as const;
    }
    if (observation.incomplete) return yield* unsupported();
    if (detachedSchedule(binding, sub))
      return {
        obsolete: false,
        observation,
        detached: true,
        invoiceId,
      } as const;
  }
  if (work.replacement && sub) {
    const replacement = yield* Effect.fromResult(work.replacement);
    const adjustment =
      invoice?.billing_reason === "subscription_update" &&
      parent?.metadata?.synza_subscription_id === replacement.target.selectionId
        ? invoice.id
        : undefined;
    const upgrade = yield* verifyUpgrade(ctx, observation, sub, replacement, {
      adjustment,
      lifecycle: !replacementEvent,
    });
    retain(observation, upgrade.pendingAnchor);
    if (upgrade.failure) return yield* upgrade.failure;
    return { obsolete: false, observation, upgrade, invoiceId } as const;
  }
  return { obsolete: false, observation, invoiceId } as const;
});

const reference = Schema.Union([Schema.String, Schema.Struct({ id: Schema.String })]);
const metadata = Schema.optional(
  Schema.NullOr(Schema.Struct({ synza_subscription_id: Schema.optional(Schema.String) })),
);
const hasStartMetadata = Schema.is(Schema.Struct({ metadata }));
const isCheckout = Schema.is(
  Schema.Struct({
    object: Schema.Literal("checkout.session"),
    id: Schema.String,
    customer: reference,
    client_reference_id: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const isSchedule = Schema.is(
  Schema.Struct({
    object: Schema.Literal("subscription_schedule"),
    id: Schema.String,
    customer: reference,
    subscription: Schema.optional(Schema.NullOr(reference)),
    released_subscription: Schema.optional(Schema.NullOr(reference)),
  }),
);
const isSubscription = Schema.is(
  Schema.Struct({
    object: Schema.Literal("subscription"),
    id: Schema.String,
    customer: reference,
    status: Schema.optional(Schema.String),
    ended_at: Schema.optional(Schema.NullOr(Schema.Finite)),
  }),
);
const isLinkedInvoice = Schema.is(
  Schema.Struct({
    object: Schema.Literal("invoice"),
    id: Schema.String,
    customer: reference,
    billing_reason: Schema.String,
    parent: Schema.Struct({
      type: Schema.Literal("subscription_details"),
      subscription_details: Schema.Struct({
        subscription: reference,
        metadata,
      }),
    }),
  }),
);
