/* Bind Subscription commands and execute changes to existing Stripe agreements. */
import { Clock, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { SubscriptionSummary } from "synza";
import {
  reserveReplacement,
  billingTransaction,
  checkRenewalIdentity,
  reserveEndSelection,
  acceptConfirmedEnd,
  closePendingSelection,
  confirmRenewalSelection,
} from "synza/provider";
import type { Agreement, SubscriptionProvider, ReplacementTerms, Catalog } from "synza/provider";

import { resolveInvoicePayment } from "#invoice/payment.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";
import type { StripeAuthenticationAction } from "#payment-method/authentication.ts";
import { canStartDirect } from "#payment-method/route.ts";
import type { StripeContext } from "#setup/context.ts";
import { id, validId } from "#setup/read.ts";

import { acceptObservation, loadBinding, resolveCurrentAssignment } from "./lifecycle.ts";
import { canRetry, dispatch, mutationDetails, mutationKey, unresolved } from "./requests.ts";
import type { CancellationForm } from "./requests.ts";
import { changeSchedule, currentPhase, schedulePlan, scheduleSourceItem } from "./schedule.ts";
import type { ManagedSchedule } from "./schedule.ts";
import { starts, continuation } from "./start.ts";
import {
  adjustmentInvoice,
  itemTerms,
  observeSubscription,
  singleItem,
  verifiedOutcome,
  verifyAppliedTerms,
  verifyObservation,
} from "./verification.ts";
import type { Observation } from "./verification.ts";

export function subscriptionProvider(
  ctx: Context,
): SubscriptionProvider<StripeAuthenticationAction> {
  const { tables } = ctx;
  const bindings = tables.synza_stripe_subscription;
  return {
    replace: Effect.fnUntraced(function* (tx, id, customerId, target) {
      const bound = yield* readAgreement(tx, tables, id, customerId);
      if (bound.replacementSubscriptionId || bound.pendingMutation)
        return Effect.succeed({ outcome: { status: "closed" as const }, changed: undefined });
      return replace(ctx, bound, target);
    }),
    continueChange: Effect.fnUntraced(function* (tx, id, customerId, selection, timing) {
      const bound = yield* readAgreement(tx, tables, id, customerId);
      if (bound.replacementSubscriptionId !== selection)
        return yield* unresolved(selection, "replacement owner");
      const scheduled = timing === "periodEnd";
      const read = observeSubscription(
        ctx.stripe,
        bound,
        scheduled ? ["schedule"] : ["latest_invoice"],
      );
      return Effect.flatMap(read, (facts) => finishChange(ctx, bound, selection, scheduled, facts));
    }),
    cancel: (tx, agreement) => bindRenewal(ctx, tx, agreement, "cancel"),
    resume: (tx, agreement, timing) => bindRenewal(ctx, tx, agreement, "resume", timing),
    hasPendingMutation: Effect.fnUntraced(function* (tx, id, customerId) {
      const binding = yield* readAgreement(tx, tables, id, customerId);
      return binding.pendingMutation !== null;
    }),
    canStartDirect: (customer) => canStartDirect(ctx.stripe, customer),
    ...starts(ctx),
    observations: Effect.fnUntraced(function* (tx, ids) {
      const rows = yield* tx.all(
        bindings
          .where({ currentAssignmentId: { in: ids } })
          .select("currentAssignmentId", "status", "currentPeriodStartAt", "currentPeriodEndAt"),
      );
      const observations = new Map<
        string,
        Pick<SubscriptionSummary, "billingStatus" | "currentPeriodStart" | "currentPeriodEnd">
      >();
      for (const row of rows) {
        const key = row.currentAssignmentId;
        if (!key || observations.has(key)) return yield* unresolved(row.id, "assignment");
        observations.set(key, {
          billingStatus: row.status,
          currentPeriodStart: row.currentPeriodStartAt,
          currentPeriodEnd: row.currentPeriodEndAt,
        });
      }
      return observations;
    }),
  };
}

type Context = StripeContext & { readonly catalog: Catalog };
type Binding = Effect.Success<ReturnType<typeof readAgreement>>;
type Action = "cancel" | "resume";

// @lat: [[stripe#Remote execution and local acceptance]]
const readAgreement = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  id: string,
  customerId: string,
) {
  const { stripeCustomerMapping, ...binding } = yield* loadBinding(tx, tables, id, "assignment");
  const { stripeSubscriptionId } = binding;
  if (stripeCustomerMapping.customerId !== customerId || !stripeSubscriptionId)
    return yield* unresolved(id, "renewal owner");
  return {
    ...binding,
    currentAssignmentId: id,
    stripeSubscriptionId,
    stripeCustomerId: stripeCustomerMapping.stripeCustomerId,
  };
});

// @lat: [[stripe#Remote execution and local acceptance]]
const replace = Effect.fnUntraced(function* (
  ctx: Context,
  bound: Binding,
  target: ReplacementTerms,
) {
  const { db, tables, stripe } = ctx;
  const remote = bound.stripeSubscriptionId;
  const item = bound.stripeSubscriptionItemId;
  if (!item) return yield* unresolved(remote, "source item");
  const scheduled = target.timing === "periodEnd";
  const expand = scheduled ? ["schedule"] : paymentMethodExpansions;
  const source = yield* observeSubscription(stripe, bound, expand);

  const prepared = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const current = yield* resolveCurrentAssignment(tx, tables, bound, source);
      if (current.binding.pendingMutation || current.binding.replacementSubscriptionId)
        return yield* unresolved(remote, "competing mutation");
      const admission = changeSource(
        source,
        item,
        target.timing,
        yield* Clock.currentTimeMillis,
        "purchase",
      );
      if (!admission) {
        const { changed } = yield* acceptObservation(tx, ctx, current, source);
        return { changed } as const;
      }
      const { sourceItem, boundary } = admission;
      const terms =
        "terms" in source ? source.terms : yield* itemTerms(source.sub, sourceItem, remote);
      yield* verifyAppliedTerms(tx, tables, current.assignment, terms);
      const reserved = yield* reserveReplacement(tx, tables, current.assignment, target, boundary);
      yield* tx.update(tables.synza_stripe_subscription, bound.id, {
        replacementSubscriptionId: reserved.id,
        // The verified source is detached even if the previous release event is late.
        ...(bound.stripeSubscriptionScheduleId && { stripeSubscriptionScheduleId: null }),
        observationRevision: bound.observationRevision + 1,
      });
      return { selection: reserved.id, sourceItem } as const;
    }),
  );
  if (!prepared.selection)
    return { outcome: { status: "closed" as const }, changed: prepared.changed };
  const selection = prepared.selection;
  const expected = { ...bound, observationRevision: bound.observationRevision + 1 };
  const change = yield* scheduled
    ? schedulePlan(ctx, bound, source.sub, prepared.sourceItem, selection, target)
    : updatePlan(stripe, remote, item, selection, target.priceId);
  if (!change) {
    yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const binding = yield* loadBinding(tx, tables, bound.id);
        if (
          binding.replacementSubscriptionId !== selection ||
          !(yield* closePendingSelection(tx, tables, bound.currentAssignmentId, selection))
        )
          return yield* unresolved(selection, "late refusal");
        yield* tx.update(tables.synza_stripe_subscription, bound.id, {
          replacementSubscriptionId: null,
          observationRevision: binding.observationRevision + 1,
        });
      }),
    );
    return { outcome: { status: "closed" as const }, changed: undefined };
  }
  const facts = yield* change.sub
    ? verifyObservation(stripe, change.sub, bound)
    : observeSubscription(stripe, bound, ["schedule"]);
  return yield* finishChange(ctx, expected, selection, scheduled, facts, change.schedule);
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
const finishChange = Effect.fnUntraced(function* (
  ctx: Context,
  bound: Binding,
  selection: string,
  scheduled: boolean,
  facts: Observation,
  configured?: string,
) {
  const { db, tables, stripe } = ctx;
  const accept = Effect.fnUntraced(function* (
    evidence: typeof facts,
    expected: Pick<Binding, "observationRevision" | "pendingMutation">,
  ) {
    const invoice =
      !scheduled && evidence.sub.pending_update
        ? adjustmentInvoice(evidence.sub, selection)
        : undefined;
    const interaction =
      invoice && (invoice.status === "open" || invoice.status === "draft")
        ? yield* Effect.result(resolveInvoicePayment(stripe, invoice, bound.stripeCustomerId))
        : undefined;
    const { changed, decision, unfinished } = yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const current = yield* resolveCurrentAssignment(
          tx,
          tables,
          { ...bound, observationRevision: expected.observationRevision },
          evidence,
        );
        return yield* acceptObservation(tx, ctx, current, evidence, { configured });
      }),
    );
    if (unfinished || !decision || (decision === "scheduled" && expected.pendingMutation))
      return { outcome: { status: "unknown" as const }, changed };
    if (decision === "applied")
      return { outcome: { status: "accepted" as const, paymentUrl: null }, changed };
    if (decision === "closed") return { outcome: { status: "closed" as const }, changed };
    if (decision === "scheduled")
      return { outcome: { status: "scheduled" as const, paymentUrl: null }, changed };
    if (decision === "waiting")
      return { outcome: { status: "pending" as const, paymentUrl: null }, changed };
    if (interaction?._tag === "Success")
      return { outcome: continuation(interaction.success), changed };
    if (!invoice || interaction) return { outcome: { status: "unknown" as const }, changed };
    return { outcome: { status: "pending" as const, paymentUrl: null }, changed };
  });
  return yield* accept(facts, bound).pipe(
    Effect.catchTag(
      "StaleObservation",
      Effect.fnUntraced(function* (error) {
        const lookup = scheduled ? "replacement" : "binding";
        const latest = yield* loadBinding(db, tables, bound.id, lookup);
        if (latest.currentAssignmentId === selection)
          return { outcome: { status: "accepted" as const, paymentUrl: null }, changed: undefined };
        if (latest.currentAssignmentId !== bound.currentAssignmentId) return yield* error;

        // Only acknowledge the original occurrence. Withdrawal also closes a selection.
        const outstanding = latest.replacementSubscriptionId;
        if (scheduled && outstanding !== selection) {
          const applied = yield* db.one(
            tables.synza_activity_log
              .where({
                id: selection,
                subscriptionId: bound.currentAssignmentId,
                kind: "subscription.cycle_changed",
              })
              .select("id"),
          );
          if (Option.isSome(applied))
            return {
              outcome: { status: "accepted" as const, paymentUrl: null },
              changed: undefined,
            };
        }
        if (outstanding !== selection) return yield* error;

        const expand = scheduled ? ["schedule"] : ["latest_invoice"];
        const { stripeSubscriptionScheduleId, replacement } = latest;
        const scope = { ...bound, stripeSubscriptionScheduleId, replacement };
        const observation = yield* observeSubscription(stripe, scope, expand);
        return yield* accept(observation, latest);
      }),
    ),
  );
});

const paymentMethodExpansions = [
  "default_payment_method",
  "customer.invoice_settings.default_payment_method",
];

// @lat: [[subscription#Change a Plan#Paid change admission]]
function changeSource(
  observation: Observation,
  itemId: string | null,
  timing: ReplacementTerms["timing"],
  now: number,
  step: "withdraw" | "purchase",
) {
  const { sub } = observation;
  if (!itemId || observation.status === "canceled") return;
  if (step === "purchase" && (sub.schedule || observation.cutoff !== null)) return;
  if (timing === "immediate") {
    const sourceItem = singleItem(sub);
    if (sourceItem?.id === itemId && "terms" in observation && supportsReplacement(sub))
      return { sourceItem, boundary: undefined };
    return;
  }
  const boundary = observation.period?.currentPeriodEndAt;
  const sourceItem = scheduleSourceItem(sub, itemId, step === "withdraw");
  if (sourceItem && boundary && boundary.getTime() > now) return { sourceItem, boundary };
}

// @lat: [[stripe#Subscription operations]]
function supportsReplacement(sub: Stripe.Subscription) {
  const customer =
    typeof sub.customer === "string" || sub.customer.deleted ? undefined : sub.customer;
  const method = sub.default_payment_method ?? customer?.invoice_settings?.default_payment_method;
  return (
    sub.status === "active" &&
    !sub.pending_update &&
    !sub.pause_collection &&
    sub.collection_method === "charge_automatically" &&
    !sub.default_source &&
    (sub.default_payment_method || (customer && !customer.default_source)) &&
    method &&
    typeof method !== "string" &&
    method.object === "payment_method" &&
    method.type === "card" &&
    validId(method.id) &&
    id(method.customer) === id(sub.customer) &&
    (!sub.payment_settings?.payment_method_types ||
      sub.payment_settings.payment_method_types.includes("card"))
  );
}

// @lat: [[stripe#Subscription operations]]
function updatePlan(client: Stripe, remote: string, item: string, target: string, price: string) {
  return dispatch(client, target, { price: "items[0][price]" }, (request) =>
    client.subscriptions.update(
      remote,
      {
        items: [{ id: item, price }],
        payment_behavior: "pending_if_incomplete",
        proration_behavior: "always_invoice",
        billing_cycle_anchor: { type: "unchanged" },
        metadata: { synza_subscription_id: target },
        expand: ["latest_invoice"],
      },
      request,
    ),
  ).pipe(Effect.map((sub) => sub && { sub, schedule: undefined }));
}

const bindRenewal = Effect.fnUntraced(function* (
  ctx: Context,
  tx: JazzTransaction,
  agreement: Agreement,
  action: Action,
  replacementTiming?: ReplacementTerms["timing"],
) {
  const { assignmentId, customerId } = agreement;
  const bound = yield* readAgreement(tx, ctx.tables, assignmentId, customerId);
  const pending = mutationDetails(bound.pendingMutation, bound.id);
  if (bound.pendingMutation !== null && !pending)
    return yield* unresolved(bound.id, "renewal identity");
  const { canReplay } = yield* checkRenewalIdentity(
    tx,
    ctx.tables,
    agreement,
    pending?.selectionId,
  );
  return renew(ctx, bound, agreement, action, pending, canReplay, replacementTiming);
});

// @lat: [[stripe#Subscription operations]]
const renew = Effect.fnUntraced(function* (
  ctx: Context,
  bound: Binding,
  agreement: Agreement,
  action: Action,
  pending: ReturnType<typeof mutationDetails>,
  canReplay: boolean,
  replacementTiming?: ReplacementTerms["timing"],
) {
  const { stripe, db, tables } = ctx;
  const remote = bound.stripeSubscriptionId;
  const item = bound.stripeSubscriptionItemId;
  const expand = bound.stripeSubscriptionScheduleId
    ? ["schedule"]
    : bound.replacementSubscriptionId
      ? ["latest_invoice"]
      : [];
  if (replacementTiming === "immediate") expand.push(...paymentMethodExpansions);
  const observation = yield* observeSubscription(stripe, bound, expand);
  const outcome = verifiedOutcome(observation);
  const { sub } = observation;
  const managed = currentPhase(sub, bound.stripeSubscriptionScheduleId);
  const form = renewalForm(action, !!managed, observation.periodEnd);
  const future = bound.replacement?.phase === "scheduled";
  const needsUpdate = action === "cancel" ? outcome === "clear" : outcome === "end" || future;
  const selection = sub.metadata?.synza_subscription_id;

  const prepared = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const current = yield* resolveCurrentAssignment(tx, tables, bound, observation);
      const { assignment, binding } = current;
      if (
        binding.pendingMutation !== bound.pendingMutation ||
        (current.target?.phase === "pending" && current.target.timing === "periodEnd")
      )
        return yield* unresolved(remote, "superseded renewal");

      const now = yield* Clock.currentTimeMillis;
      const retryBlocked =
        pending &&
        (pending.action !== action ||
          (needsUpdate &&
            (pending.form !== form || !canRetry(pending.created, now) || !canReplay)));
      const scheduleConflict = future
        ? !managed ||
          selection === bound.replacementSubscriptionId ||
          managed.phase.end_date * 1000 <= now
        : managed && (managed.schedule.phases.at(-1) !== managed.phase || managed.item.id !== item);
      const replacementApplied =
        current.pendingId && selection === current.pendingId && !sub.pending_update;
      const uncertain = retryBlocked || scheduleConflict || replacementApplied;
      const controlled = managed ? !!sub.pending_update : controlsRenewal(sub, current.pendingId);
      // @lat: [[subscription#Change a Plan#Paid change admission]]
      const refused =
        replacementTiming && !changeSource(observation, item, replacementTiming, now, "withdraw");
      const reserve = needsUpdate && !uncertain && !controlled && !refused;

      const selectionId =
        reserve && !pending && action === "cancel"
          ? yield* reserveEndSelection(tx, tables, assignment, agreement)
          : undefined;
      const key = reserve
        ? (binding.pendingMutation ??
          mutationKey(form, now, binding.id, binding.observationRevision, selectionId))
        : undefined;

      // Refusing a POST must not roll back independently verified loss of access.
      const { changed, decision, unfinished, sourceTermsVerified } = yield* acceptObservation(
        tx,
        ctx,
        current,
        observation,
        key ? { reserveKey: key } : undefined,
      );
      if (!key) {
        if (decision === "applied") return { changed, outcome: "refused" } as const;
        if (uncertain || decision === "waiting" || (future && unfinished))
          return { changed, outcome: "unknown" } as const;
        if (controlled || refused) return { changed, outcome: "refused" } as const;
        if (observation.status !== "canceled" && observation.cutoff)
          return yield* acceptConfirmedEnd(
            tx,
            tables,
            assignment,
            agreement,
            observation.cutoff,
            changed,
          );
        return { changed, outcome };
      }

      if (managed && (unfinished || (future && decision !== "scheduled"))) {
        if (selectionId) yield* closePendingSelection(tx, tables, assignment.id, selectionId);
        return { changed, outcome: "unknown" } as const;
      }
      if ((managed || replacementTiming) && !future && !sourceTermsVerified) {
        const sourceItem = managed?.item ?? singleItem(sub);
        if (!sourceItem || sourceItem.id !== item) return yield* unresolved(remote, "source item");
        const terms =
          "terms" in observation ? observation.terms : yield* itemTerms(sub, sourceItem, remote);
        yield* verifyAppliedTerms(tx, tables, assignment, terms);
      }
      const revision = binding.observationRevision + 1;
      return { key, form, revision, created: pending?.created ?? now, changed } as const;
    }),
  );
  if ("outcome" in prepared) return prepared;

  const send = sendRenewal(ctx, bound, prepared, agreement, managed);
  if (!prepared.changed) return yield* send;
  // The preflight may have independently restricted access. Notify even if the update fails.
  const evidence = yield* send.pipe(
    Effect.onError(() => agreement.notify({ changed: prepared.changed })),
  );
  return { ...evidence, changed: prepared.changed };
});

const sendRenewal = Effect.fnUntraced(function* (
  ctx: Context,
  bound: Binding,
  {
    key,
    revision,
    form,
    created,
  }: { key: string; revision: number; form: CancellationForm; created: number },
  agreement: Agreement,
  managed?: ManagedSchedule,
) {
  const { stripe, db, tables } = ctx;
  const remote = bound.stripeSubscriptionId;
  const result = yield* managed
    ? changeSchedule(stripe, managed, key, form === "terminate")
    : updateRenewal(stripe, remote, key, form, created, bound.pendingMutation === null);
  if (result === null) return yield* reject(ctx, bound, key, revision);

  const replay =
    bound.pendingMutation !== null ||
    result?.lastResponse.headers["idempotent-replayed"] === "true";
  const accept = Effect.fnUntraced(function* (
    expected: Pick<Binding, "observationRevision" | "pendingMutation">,
  ) {
    const competing = expected.observationRevision !== revision;
    const facts = yield* replay || competing || !result
      ? observeSubscription(stripe, bound, managed ? ["schedule"] : [])
      : verifyObservation(stripe, result, bound);
    return yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const current = yield* resolveCurrentAssignment(
          tx,
          tables,
          { ...bound, observationRevision: expected.observationRevision },
          facts,
        );
        if (current.binding.pendingMutation !== expected.pendingMutation)
          return yield* unresolved(remote, "superseded update");
        const { changed, decision, unfinished } = yield* acceptObservation(
          tx,
          ctx,
          current,
          facts,
          { executedKey: key, released: form === "release" ? managed?.schedule.id : undefined },
        );
        const outcome = verifiedOutcome(facts);
        if (managed) {
          const active = currentPhase(facts.sub, managed.schedule.id);
          const confirmed =
            form === "release"
              ? !facts.sub.schedule && outcome === "clear"
              : active &&
                active.schedule.phases.at(-1) === active.phase &&
                active.schedule.end_behavior === "cancel" &&
                facts.sub.cancel_at === managed.phase.end_date;
          if (
            !confirmed ||
            unfinished ||
            (bound.replacement?.phase === "scheduled" &&
              decision !== "closed" &&
              current.target?.phase === "scheduled")
          )
            return { changed, outcome: "unknown" } as const;
        } else if (
          controlsRenewal(facts.sub, current.pendingId) ||
          (!expected.pendingMutation && outcome !== (form === "end" ? "end" : "clear"))
        )
          return { changed, outcome: "unknown" } as const;
        // Another acceptance may have withdrawn this selection while leaving End in force.
        if (competing && outcome === "end") {
          const id = mutationDetails(key, bound.id)?.selectionId;
          if (!(yield* confirmRenewalSelection(tx, tables, current.assignment, agreement, id)))
            return { changed, outcome: "unknown" } as const;
        }
        return { changed, outcome };
      }),
    );
  });
  return yield* accept({ observationRevision: revision, pendingMutation: key }).pipe(
    Effect.catchTag(
      "StaleObservation",
      Effect.fnUntraced(function* (error) {
        const latest = yield* loadBinding(db, tables, bound.id);
        if (latest.pendingMutation !== null && latest.pendingMutation !== key) return yield* error;
        return yield* accept(latest);
      }),
    ),
  );
});

const reject = Effect.fnUntraced(function* (
  ctx: Context,
  bound: Binding,
  key: string,
  revision: number,
) {
  return yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* loadBinding(tx, ctx.tables, bound.id);
      if (current.pendingMutation !== key || current.observationRevision !== revision)
        return yield* unresolved(bound.id, "late refusal");
      const target = mutationDetails(key, bound.id)?.selectionId;
      if (target && current.currentAssignmentId)
        yield* closePendingSelection(tx, ctx.tables, current.currentAssignmentId, target);
      yield* tx.update(ctx.tables.synza_stripe_subscription, bound.id, {
        pendingMutation: null,
        observationRevision: revision + 1,
      });
      return { changed: undefined, outcome: "refused" } as const;
    }),
  );
});

// @lat: [[stripe#Subscription operations]]
function renewalForm(action: Action, managed: boolean, periodEnd: boolean): CancellationForm {
  if (managed) return action === "cancel" ? "terminate" : "release";
  if (action === "cancel") return "end";
  // Period-end cancellation can also report a timestamp in cancel_at.
  return periodEnd ? "period" : "explicit";
}

function controlsRenewal(sub: Stripe.Subscription, target: string | null) {
  const pending = sub.pending_update;
  return (
    !!sub.schedule ||
    (!!pending &&
      (!target ||
        pending.metadata?.synza_subscription_id !== target ||
        pending.cancel_at_period_end !== null))
  );
}

const updateRenewal = Effect.fnUntraced(function* (
  client: Stripe,
  remote: string,
  key: string,
  form: CancellationForm,
  created: number,
  first: boolean,
) {
  const now = yield* Clock.currentTimeMillis;
  if (!canRetry(created, now)) return yield* unresolved(remote, "expired retry");
  const params: Stripe.SubscriptionUpdateParams =
    form === "explicit" ? { cancel_at: "" } : { cancel_at_period_end: form === "end" };
  return yield* dispatch(client, remote, { key, first }, (request) =>
    client.subscriptions.update(remote, params, request),
  );
});
