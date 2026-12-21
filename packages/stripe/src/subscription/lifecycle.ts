/* Accept current Stripe observations against the bound assignment and record Core outcomes. */
import { DateTime, Effect, Option, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { acceptLifecycle, acceptTermination, assessEligibility } from "synza/provider";
import type { BillingReads, Catalog } from "synza/provider";

import { stripeCustomerOwner } from "#customer/provider.ts";
import type { app, SynzaStripeSubscription } from "#jazz/bindings/jazz.generated.ts";

import { StaleObservation, invalidEvidence, mutationDetails, unresolved } from "./requests.ts";
import type { SubscriptionUnresolved } from "./requests.ts";
import { scheduleDecision } from "./schedule.ts";
import { replacementDecision, verifyAppliedTerms } from "./verification.ts";
import type { Observation } from "./verification.ts";

export type CurrentAssignment = Effect.Success<ReturnType<typeof resolveCurrentAssignment>>;
type Evidence = {
  reserveKey?: never;
  stripeInvoiceId?: string | undefined;
  unfinished?: SubscriptionUnresolved | undefined;
  executedKey?: string | null;
  voidedTarget?: string | undefined;
  configured?: string | undefined;
  released?: string | undefined;
};

// @lat: [[subscription#Renewal and payment failure]]
export const resolveCurrentAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  bound: Pick<
    SynzaStripeSubscription,
    "id" | "observationRevision" | "currentAssignmentId" | "stripeCustomerMappingId"
  >,
  observation: Observation,
) {
  const bindings = tables.synza_stripe_subscription;
  const rows = yield* tx.all(
    bindings
      .where({ stripeSubscriptionId: observation.stripeSubscriptionId })
      .include({
        replacement: tables.synza_subscription.include({
          planVersion: tables.synza_plan_version.select("priceCurrency"),
        }),
        currentAssignment: tables.synza_subscription.include({
          planVersion: tables.synza_plan_version.select("priceCurrency", "groupId"),
        }),
      })
      .limit(2),
  );
  const [binding] = rows;
  if (rows.length !== 1 || binding.id !== bound.id)
    return yield* unresolved(bound.id, "Subscription binding");

  const owner = Option.getOrUndefined(
    yield* stripeCustomerOwner(tx, tables, observation.stripeCustomerId),
  );
  if (
    !owner ||
    owner.mappingId !== bound.stripeCustomerMappingId ||
    binding.stripeCustomerMappingId !== owner.mappingId
  )
    return yield* unresolved(bound.id, "Customer mapping");

  if (binding.observationRevision !== bound.observationRevision)
    return yield* new StaleObservation({ reference: bound.id });
  const assignment = binding.currentAssignment;
  if (
    !assignment ||
    assignment.id !== bound.currentAssignmentId ||
    assignment.customerId !== owner.customerId
  )
    return yield* unresolved(bound.id, "assignment owner");

  if (assignment.phase !== "accepted" || !assignment.activatedAt || !assignment.eligibility)
    return yield* unresolved(bound.id, "assignment state");

  // Free assignments have neither a billing interval nor a Plan currency.
  if (!assignment.billingInterval && !assignment.planVersion?.priceCurrency)
    return yield* unresolved(bound.id, "paid assignment");

  const target = binding.replacement;
  const pendingId = target?.phase === "pending" ? target.id : null;
  return { binding, assignment, owner, target, pendingId };
});

// @lat: [[subscription#Renewal and payment failure]]
export const acceptObservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  { tables, catalog }: { tables: typeof app; catalog: Catalog },
  current: CurrentAssignment,
  observation: Observation,
  input: Evidence | { reserveKey: string } = {},
) {
  const { binding, assignment, owner, target } = current;
  const { reserveKey } = input;
  const evidence = "reserveKey" in input ? {} : input;
  const { stripeInvoiceId, unfinished: outstanding, executedKey } = evidence;
  const bindings = tables.synza_stripe_subscription;

  // @lat: [[stripe#Verification by operation#Lifecycle changes]]
  if (assignment.endedAt) {
    if (binding.status !== "canceled" || observation.status !== "canceled")
      return yield* unresolved(binding.id, "ended assignment");
    if (stripeInvoiceId) yield* tx.update(bindings, binding.id, { stripeInvoiceId });
    return { changed: undefined, owner, unfinished: outstanding, decision: undefined };
  }

  if (observation.status === "canceled") {
    if (
      binding.replacementSubscriptionId &&
      (!target ||
        target.customerId !== owner.customerId ||
        target.sourceAssignmentId !== assignment.id ||
        (target.phase !== "pending" && target.phase !== "scheduled"))
    )
      return yield* unresolved(binding.id, "terminated replacement");
    yield* acceptTermination(
      tx,
      tables,
      catalog,
      assignment,
      observation.endedAt,
      mutationDetails(binding.pendingMutation, binding.id)?.selectionId,
      target?.id,
    );
    yield* tx.update(bindings, binding.id, {
      ...(stripeInvoiceId && { stripeInvoiceId }),
      status: "canceled",
      replacementSubscriptionId: null,
      stripeSubscriptionScheduleId: null,
      pendingMutation: null,
      endedAt: observation.endedAt,
      observationRevision: binding.observationRevision + 1,
    });
    return {
      changed: owner.customerId,
      owner,
      unfinished: outstanding,
      decision: "closed" as const,
    };
  }

  const { eligibility, status, cutoff } = observation;
  const now = yield* DateTime.nowAsDate;
  const assessment = assessEligibility(assignment, cutoff, now);
  const owned = binding.stripeSubscriptionScheduleId ?? evidence.configured ?? null;
  const pending = mutationDetails(binding.pendingMutation, binding.id);
  const completed =
    !!executedKey && executedKey === binding.pendingMutation && cutoff !== undefined;
  const resumed = completed && pending?.action === "resume";
  const verified = yield* Effect.result(
    verifyLifecycle(tx, tables, current, observation, assessment, evidence, owned, resumed),
  );
  const unfinished = Result.isFailure(verified) ? verified.failure : undefined;
  if (unfinished?._tag === "JazzError") return yield* unfinished;
  const acceptPartial =
    eligibility !== "eligible" || assessment.cutoffChanged || !!reserveKey || completed;
  if (unfinished && !acceptPartial) return yield* unfinished;

  const verification = Result.getOrUndefined(verified);
  const { decision, item } = verification ?? {};
  const sourceTermsVerified = verification && "sourceTermsVerified" in verification;
  const facts = {
    eligibility: unfinished && eligibility === "eligible" ? "preserve" : eligibility,
    change: decision,
    pendingSelectionId: pending?.selectionId,
    completed,
  } as const;
  const accepted = yield* acceptLifecycle(tx, tables, assignment, target, assessment, facts);
  const { changed, confirmed, successorId, completion } = accepted;

  const reservation = unfinished && binding.stripeSubscriptionScheduleId ? undefined : reserveKey;
  const pendingMutation = completed ? null : reservation;
  const clearSchedule = !observation.sub.schedule && (!target || completion);
  const period =
    observation.period ??
    (item && {
      currentPeriodStartAt: new Date(item.current_period_start * 1000),
      currentPeriodEndAt: new Date(item.current_period_end * 1000),
    });

  // @lat: [[webhookProcessing#Concurrency and ordering]]
  // A confirmation invalidates older reads even if no commercial fact changed.
  yield* tx.update(bindings, binding.id, {
    ...(pendingMutation !== undefined && { pendingMutation }),
    ...(successorId && { currentAssignmentId: successorId }),
    ...(completion && { replacementSubscriptionId: null }),
    ...((confirmed || clearSchedule) && {
      stripeSubscriptionScheduleId: clearSchedule ? null : owned,
    }),
    ...(item && { stripeSubscriptionItemId: item.id }),
    ...(stripeInvoiceId && { stripeInvoiceId }),
    ...(binding.status !== status && { status }),
    ...(period &&
      (item ||
        binding.currentPeriodStartAt?.getTime() !== period.currentPeriodStartAt.getTime() ||
        binding.currentPeriodEndAt?.getTime() !== period.currentPeriodEndAt.getTime()) &&
      period),
    observationRevision: binding.observationRevision + 1,
  });
  return { changed, owner, unfinished, decision, sourceTermsVerified };
});

const verifyLifecycle = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  { binding, assignment, owner, target }: CurrentAssignment,
  observation: Exclude<Observation, { status: "canceled" }>,
  assessment: ReturnType<typeof assessEligibility>,
  { unfinished, released, voidedTarget }: Evidence,
  owned: string | null,
  resumed: boolean,
) {
  const { sub, cutoff, status } = observation;
  const scheduled = target?.timing === "periodEnd";
  if (unfinished) return yield* unfinished;
  if ("itemFailure" in observation && !scheduled) return yield* observation.itemFailure;
  if (cutoff === undefined) return yield* invalidEvidence(binding.id, "unresolved cutoff");

  const replacing = binding.replacementSubscriptionId;
  if (replacing && (!target || target.customerId !== owner.customerId))
    return yield* unresolved(binding.id, "replacement target");
  const history = replacing && "history" in observation ? observation.history : undefined;
  if (history?._tag === "Failure") return yield* history.failure;

  const verify =
    replacing &&
    target &&
    (scheduled
      ? scheduleDecision(
          tx,
          tables,
          binding,
          assignment,
          target,
          sub,
          owned,
          released,
          assessment.recordedAt,
          history?.success,
        )
      : replacementDecision(tx, tables, binding, target, sub, voidedTarget));
  const change = verify ? yield* verify : undefined;
  const decision = change?.decision;
  if (decision === "waiting" || decision === "scheduled") return change;
  if (decision === "applied" && target) {
    if (assessment.blocked || (assignment.accessEndsAt && !cutoff && !resumed))
      return yield* unresolved(target.id, "replacement cutoff");
    return change;
  }

  if (observation.eligibility !== "eligible") return change;
  if ("itemFailure" in observation) return yield* observation.itemFailure;
  if (observation.itemId !== binding.stripeSubscriptionItemId)
    return yield* unresolved(binding.id, "assignment item");

  // Schedule closure already verified the bound source and its terms.
  if (scheduled && decision === "closed") return change;
  if (assessment.requiresRestorationEvidence || status === "trialing" || decision === "closed") {
    yield* verifyAppliedTerms(tx, tables, assignment, observation.terms);
    return { decision, item: change?.item, sourceTermsVerified: true } as const;
  }
  return change;
});

// @lat: [[stripe#Operation identity and correlation]]
type CustomerMapping = { customerId: string; stripeCustomerId: string };
export type StartBinding = SynzaStripeSubscription & { stripeCustomerMapping: CustomerMapping };

export function validBinding(
  row: (SynzaStripeSubscription & { stripeCustomerMapping: CustomerMapping | null }) | undefined,
): row is StartBinding {
  return (
    !!row?.stripeCustomerMapping && !(row.paymentRoute === "direct" && row.stripeCheckoutSessionId)
  );
}

export const loadBinding = Effect.fnUntraced(function* (
  db: BillingReads,
  tables: typeof app,
  id: string,
  lookup: "assignment" | "replacement" | "binding" = "binding",
) {
  const byAssignment = lookup === "assignment";
  const row = Option.getOrUndefined(
    yield* db.one(
      tables.synza_stripe_subscription
        .where(byAssignment ? { currentAssignmentId: id } : { id })
        .include({
          ...(lookup !== "binding" && {
            replacement: tables.synza_subscription.select("id", "phase", "boundaryAt"),
          }),
          stripeCustomerMapping: tables.synza_stripe_customer.select(
            "customerId",
            "stripeCustomerId",
          ),
        }),
    ),
  );
  if (!validBinding(row)) return yield* unresolved(id, "Start binding");
  return row;
});
