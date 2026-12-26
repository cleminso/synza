/* Route verified deliveries by original payment and current agreement ownership. */
import { Effect, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { billingTransaction, resolveChange, SubscriptionUnknown } from "synza/provider";
import type { Notify } from "synza/provider";

import type { StripeContext } from "#setup/context.ts";
import { withPrimaryFailure } from "#setup/error.ts";
import { id, invalidResponse, validId } from "#setup/read.ts";
import { processWebhook, UnhandledWebhook } from "#webhook/processing.ts";
import type { Delivery } from "#webhook/verification.ts";

import {
  readAgreement,
  checkAgreement,
  checkInvoiceClaim,
  invoiceClaims,
  detachedSchedule,
  observe,
  recordAgreement,
  restrictAgreement,
  terminal,
  instant,
} from "./agreement.ts";
import type { Observation } from "./agreement.ts";
import { recordChange, verifyChange } from "./change.ts";
import { retrieveSubscription } from "./discovery.ts";
import { renewalTerms, verifyRenewal } from "./end.ts";
import { prepareStartEvent, isSettledSession, recordStart, resolveStart } from "./start.ts";
import type { StartEvent } from "./start.ts";
import { recordUpgrade, verifyUpgrade } from "./upgrade.ts";

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
export const subscriptionEvent = Effect.fnUntraced(function* (
  ctx: StripeContext,
  event: Delivery,
  resourceId: string,
  notify: Notify,
) {
  const work = subscriptionWork(ctx, event, notify);
  const result = yield* processWebhook(ctx.db, ctx.tables, event, resourceId, work);
  if (Option.isSome(result) && result.value.occurrences.length)
    yield* notify({ occurrences: result.value.occurrences });
});

export function subscriptionWork(ctx: StripeContext, event: Delivery, notify: Notify) {
  const refs = references(event);
  const preserveRestriction = (evidence: Evidence) =>
    "observation" in evidence
      ? preserveLoss(
          ctx,
          notify,
          evidence.observation,
          evidence.kind === "upgrade" ? evidence.pendingAnchor : undefined,
        )
      : Effect.void;
  return {
    read: readEvidence(ctx, event, notify, refs),
    accept: (tx: JazzTransaction, evidence: Evidence) => acceptEvidence(ctx, tx, evidence, refs),
    preserveRestriction,
    rejected: (evidence: Evidence, error: unknown) =>
      error instanceof SubscriptionUnknown || error instanceof UnhandledWebhook
        ? preserveRestriction(evidence)
        : Effect.void,
  };
}

const preserveLoss = Effect.fnUntraced(function* (
  ctx: StripeContext,
  notify: Notify,
  observation: Observation,
  anchor?: Date,
) {
  const occurrences = yield* restrictAgreement(ctx, observation, anchor);
  if (occurrences?.length) yield* notify({ occurrences });
});

// @lat: [[stripe#Operation identity and correlation]]
function references(event: Delivery) {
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
  const stripeInvoiceId = creation
    ? invoice.id
    : session
      ? (id(session.invoice) ?? undefined)
      : undefined;
  const stripeSubscriptionId =
    subscription?.id ??
    (schedule && id(schedule.subscription ?? schedule.released_subscription ?? null)) ??
    (parent && id(parent.subscription)) ??
    (session && id(session.subscription));
  const checkout =
    event.type.startsWith("checkout.session.") && isCheckout(object) ? object : undefined;
  const stripeCustomerId = id(
    subscription?.customer ?? schedule?.customer ?? invoice?.customer ?? checkout?.customer ?? null,
  );
  const unsupported = new UnhandledWebhook({
    eventId: event.id,
    domain: invoice ? "invoice" : schedule ? "subscription_schedule" : "subscription",
  });
  return {
    invoice,
    subscription,
    schedule,
    deleted,
    session,
    parent,
    creation,
    stripeInvoiceId,
    stripeSubscriptionId,
    checkout,
    stripeCustomerId,
    unsupported,
  };
}

type References = ReturnType<typeof references>;

// @lat: [[stripe#Verification by operation#Invoice evidence]]
// A retained claim can identify an agreement for restriction only.
export const preserveInvoiceLoss = Effect.fnUntraced(function* (
  ctx: StripeContext,
  event: Delivery,
  notify: Notify,
) {
  const invoice = event.data.object;
  if (!isInvoice(invoice) || !validId(invoice.id)) return;
  const stripeCustomerId = id(invoice.customer);
  if (!validId(stripeCustomerId)) return;
  const binding = yield* billingTransaction(ctx.db, (tx) =>
    retainedAgreement(ctx, tx, invoice.id, stripeCustomerId),
  );
  if (!binding) return;
  const sub = yield* retrieveSubscription(ctx.stripe, binding.stripeSubscriptionId, "terms");
  yield* preserveLoss(ctx, notify, yield* observe(ctx, binding, sub));
});

const retainedAgreement = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  stripeInvoiceId: string,
  stripeCustomerId: string,
) {
  const [claim, other] = yield* invoiceClaims(ctx, tx, stripeInvoiceId);
  if (
    !claim ||
    other ||
    claim.stripeStartInvoiceId === claim.stripeReplacementInvoiceId ||
    !validId(claim.stripeSubscriptionId)
  )
    return;
  const binding = yield* readAgreement(ctx, tx, claim.stripeSubscriptionId);
  if (
    !binding ||
    binding.id !== claim.id ||
    binding.currentAssignment.endedAt ||
    binding.stripeCustomerMapping.stripeCustomerId !== stripeCustomerId
  )
    return;
  return binding;
});

const resolveOperation = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  event: Delivery,
  refs: References,
) {
  const { stripeSubscriptionId, stripeCustomerId, session, stripeInvoiceId, unsupported } = refs;
  if (stripeSubscriptionId && validId(stripeSubscriptionId)) {
    const binding = yield* readAgreement(ctx, tx, stripeSubscriptionId);
    if (binding) {
      if (stripeCustomerId !== binding.stripeCustomerMapping.stripeCustomerId)
        return yield* unsupported;
      // The accepted Start proves the original terms. Current terms can reflect End or termination.
      if (session) {
        if (
          binding.paymentRoute !== "checkout" ||
          !validId(session.id) ||
          session.id !== binding.stripeCheckoutSessionId ||
          (session.client_reference_id !== null && session.client_reference_id !== binding.id) ||
          (session.invoice !== null &&
            (!validId(stripeInvoiceId) ||
              (binding.stripeStartInvoiceId && stripeInvoiceId !== binding.stripeStartInvoiceId)))
        )
          return yield* unsupported;
      }
      return {
        binding,
        scheduled:
          binding.stripeSubscriptionScheduleId &&
          !binding.replacementSubscriptionId &&
          !refs.deleted
            ? yield* Effect.result(renewalTerms(ctx, tx, binding))
            : undefined,
        // Only replacement work depends on Price attribution. Keep the owned binding usable.
        replacement:
          binding.replacementSubscriptionId && !refs.deleted
            ? yield* Effect.result(
                resolveChange(
                  ctx,
                  tx,
                  binding.currentAssignment,
                  binding.replacementSubscriptionId,
                ),
              )
            : undefined,
      };
    }
  }
  const { invoice, subscription, checkout, creation, parent, deleted } = refs;
  let links: StartEvent["links"];
  let selectionId: string | null | undefined;
  if (creation && stripeSubscriptionId && invoice) {
    links = { stripeInvoiceId: invoice.id, stripeSubscriptionId };
    selectionId = parent?.metadata?.synza_subscription_id;
  } else if (
    subscription &&
    (deleted ||
      [
        "customer.subscription.created",
        "customer.subscription.updated",
        "customer.subscription.paused",
        "customer.subscription.resumed",
      ].includes(event.type)) &&
    hasStartMetadata(event.data.object)
  ) {
    links = { stripeSubscriptionId: subscription.id };
    selectionId = event.data.object.metadata?.synza_subscription_id;
  } else if (checkout) {
    links = { sessionId: checkout.id };
    selectionId = checkout.client_reference_id;
  } else return yield* unsupported;
  return yield* prepareStartEvent(
    tx,
    ctx,
    { id: event.id, type: event.type, session, links },
    selectionId,
    stripeCustomerId,
  );
});

type Bound = Extract<Effect.Success<ReturnType<typeof resolveOperation>>, { binding: unknown }>;
const readEvidence = Effect.fnUntraced(function* (
  ctx: StripeContext,
  event: Delivery,
  notify: Notify,
  refs: References,
) {
  if (event.type.startsWith("invoice.") && !validId(refs.stripeSubscriptionId)) {
    const failure = new UnhandledWebhook({ eventId: event.id, domain: "invoice" });
    yield* withPrimaryFailure(failure, preserveInvoiceLoss(ctx, event, notify));
    return yield* failure;
  }
  const work = yield* billingTransaction(ctx.db, (tx) => resolveOperation(ctx, tx, event, refs));
  if ("start" in work)
    return { kind: "start", start: yield* resolveStart(ctx, work.start) } as const;
  const { invoice, subscription, deleted, stripeInvoiceId, unsupported } = refs;
  const { binding } = work;
  const source = binding.currentAssignment;
  const conflict = conflictsWithInvoiceBinding(refs, binding);
  const replacementEvent =
    event.type === "customer.subscription.pending_update_expired" ||
    event.type === "customer.subscription.pending_update_applied" ||
    invoice?.billing_reason === "subscription_update";
  if (source.endedAt && !(work.replacement && replacementEvent)) {
    if (conflict) return yield* unsupported;
    // The lifecycle effect is obsolete, not the original Start's financial attribution.
    return { kind: "history", binding, stripeInvoiceId } as const;
  }
  const sub = deleted
    ? undefined
    : yield* retrieveSubscription(
        ctx.stripe,
        binding.stripeSubscriptionId,
        work.replacement ? "invoice" : "terms",
      );
  const observation = sub
    ? yield* observe(ctx, binding, sub)
    : terminal(binding, instant(subscription?.ended_at));
  if (source.endedAt && observation.status !== "canceled") return yield* unsupported;
  // @lat: [[webhookProcessing#Receipt and effect acceptance]]
  const evidence = yield* verifyLifecycle(
    ctx,
    refs,
    work,
    observation,
    replacementEvent,
    conflict,
  ).pipe(
    Effect.tapError((error) => withPrimaryFailure(error, preserveLoss(ctx, notify, observation))),
  );
  if (evidence.kind === "upgrade" && evidence.failure) {
    yield* withPrimaryFailure(
      evidence.failure,
      preserveLoss(ctx, notify, observation, evidence.pendingAnchor),
    );
    return yield* evidence.failure;
  }
  return evidence;
});

// @lat: [[stripe#Operation identity and correlation]]
function conflictsWithInvoiceBinding(
  { invoice, creation, parent }: References,
  binding: Bound["binding"],
) {
  if (!invoice) return false;
  if (!validId(invoice.id)) return true;
  if (creation)
    return Boolean(
      (binding.stripeStartInvoiceId && binding.stripeStartInvoiceId !== invoice.id) ||
      (parent?.metadata?.synza_subscription_id &&
        parent.metadata.synza_subscription_id !== binding.id),
    );
  return (
    invoice.id === binding.stripeStartInvoiceId ||
    (invoice.billing_reason !== "subscription_cycle" &&
      invoice.billing_reason !== "subscription_update") ||
    (invoice.id === binding.stripeReplacementInvoiceId &&
      invoice.billing_reason !== "subscription_update")
  );
}

const verifyLifecycle = Effect.fnUntraced(function* (
  ctx: StripeContext,
  refs: References,
  work: Bound,
  observation: Observation,
  replacementEvent: boolean,
  conflict: boolean,
) {
  const { invoice, stripeInvoiceId, schedule, parent, unsupported } = refs;
  const { subscription: sub } = observation;
  const { binding } = work;
  if (observation.itemFailure) return yield* observation.itemFailure;
  // The creation response is the only ownership proof. Do not supersede its
  // reservation with a routine observation before the attachment checkpoint.
  const attaching = binding.mutation?.action === "attach" && observation.status !== "canceled";
  // A delayed Schedule event can trigger a fresh read of the owned Subscription.
  // Never accept an unowned attachment from the event or from that read.
  const foreign =
    schedule &&
    schedule.id !== binding.stripeSubscriptionScheduleId &&
    (sub?.schedule === undefined || id(sub.schedule) !== binding.stripeSubscriptionScheduleId);
  if (foreign || attaching || conflict) return yield* unsupported;
  // @lat: [[webhook#Supported events]]
  if (work.scheduled && sub && observation.status !== "canceled") {
    const terms = yield* Effect.fromResult(work.scheduled);
    const target = terms?.scheduled;
    // @lat: [[webhookProcessing#Failure and continuation]]
    // Keep the webhook's internal error response without reporting contradictory terms as ownership loss.
    const verified = terms?.source
      ? yield* verifyRenewal(ctx, observation, terms, "delivery").pipe(
          Effect.mapError((cause) => {
            if (cause._tag === "SubscriptionConflict") return unsupported;
            if (cause._tag === "SubscriptionUnknown") return invalidResponse(sub.id, "renewal");
            return cause;
          }),
        )
      : undefined;
    if (verified && !verified.applied) {
      return {
        kind: "agreement",
        observation: verified.current,
        renewalOnly: !!terms?.action,
        stripeInvoiceId,
        withdrawnId: target?.target.row.id,
        detached: verified.detached,
      } as const;
    }
    if (target) {
      const change = verified?.applied ?? (yield* verifyChange(ctx, observation, target));
      return { kind: "change", ...change, stripeInvoiceId } as const;
    }
  }
  if (observation.incomplete)
    return yield* invalidResponse(binding.stripeSubscriptionId, "Subscription");
  if (work.replacement && sub) {
    const replacement = yield* Effect.fromResult(work.replacement);
    const adjustment =
      invoice?.billing_reason === "subscription_update" &&
      parent?.metadata?.synza_subscription_id === replacement.target.row.id
        ? invoice.id
        : undefined;
    const upgrade = yield* verifyUpgrade(
      ctx,
      observation,
      replacement,
      replacementEvent ? { kind: "delivery", adjustment } : { kind: "lifecycle" },
    );
    return { kind: "upgrade", ...upgrade, stripeInvoiceId } as const;
  }
  return {
    kind: "agreement",
    observation,
    stripeInvoiceId,
    withdrawnId: undefined,
    renewalOnly: false,
    detached: !!sub && detachedSchedule(binding, sub),
  } as const;
});

type Evidence = Effect.Success<ReturnType<typeof readEvidence>>;
// @lat: [[webhookProcessing#Receipt and effect acceptance]]
const acceptEvidence = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  evidence: Evidence,
  refs: References,
) {
  if (evidence.kind === "start") return yield* recordStart(ctx, tx, evidence.start);
  // @lat: [[stripe#Verification by operation#Invoice evidence]]
  // Cycle and update can complete without linking an Invoice.
  const { invoice, creation, unsupported } = refs;
  const binding = evidence.kind === "history" ? evidence.binding : evidence.observation.binding;
  let { stripeInvoiceId } = evidence;
  if (stripeInvoiceId && binding.stripeStartInvoiceId === stripeInvoiceId) {
    // Recheck the retained Start claim with the receipt. Only new links need recording.
    yield* checkInvoiceClaim(ctx, tx, binding, stripeInvoiceId).pipe(
      Effect.catchTag("SubscriptionUnknown", () => Effect.fail(unsupported)),
    );
    stripeInvoiceId = undefined;
  }
  if (invoice && !creation) {
    const [claim, other] = yield* invoiceClaims(ctx, tx, invoice.id);
    if (
      claim &&
      (other ||
        claim.id !== binding.id ||
        claim.stripeStartInvoiceId === invoice.id ||
        invoice.billing_reason !== "subscription_update")
    )
      return yield* unsupported;
  }
  switch (evidence.kind) {
    case "history": {
      if (stripeInvoiceId) {
        const current = yield* checkAgreement(ctx, tx, binding);
        yield* checkInvoiceClaim(ctx, tx, current, stripeInvoiceId);
        if (!current.stripeStartInvoiceId)
          yield* tx.update(ctx.tables.synza_stripe_subscription, current.id, {
            stripeStartInvoiceId: stripeInvoiceId,
          });
      }
      return { occurrences: [] };
    }
    case "change":
      return yield* recordChange(ctx, tx, evidence, stripeInvoiceId).pipe(
        Effect.flatMap(confirmed),
      );
    case "upgrade":
      return yield* recordUpgrade(ctx, tx, evidence, stripeInvoiceId).pipe(
        Effect.flatMap(confirmed),
      );
    case "agreement":
      return yield* recordAgreement(ctx, tx, { ...evidence, stripeInvoiceId });
  }
});

function confirmed<T extends { outcome: string }>(result: T) {
  return result.outcome === "unknown"
    ? Effect.fail(new SubscriptionUnknown())
    : Effect.succeed(result);
}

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
const isInvoice = Schema.is(
  Schema.Struct({ object: Schema.Literal("invoice"), id: Schema.String, customer: reference }),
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
