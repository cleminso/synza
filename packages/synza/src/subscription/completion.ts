/* Accept verified payment facts against the target and Customer read in this transaction. */
import { Array, Data, DateTime, Effect, Exit, Option } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import type { InvalidAllowancePeriod } from "#entitlement/period.ts";
import type { app, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";

import { activatePaid } from "./activation.ts";
import { isCurrentStart, matchesSelection, occupiedPlans, verifySource } from "./occupancy.ts";
import type { MissingAssignmentTerms, StartConflict, StartTerms } from "./occupancy.ts";

// @lat: [[storage#Acceptance composition]]
export const completePaidStart = Effect.fnUntraced(function* <Action, E>(
  tx: JazzTransaction,
  tables: Tables,
  evidence: StartEvidence<Action, E>,
) {
  const { target, record } = yield* evidence.recheck(tx);
  const outcome = yield* applyPayment(tx, tables, target, evidence.terms, evidence.facts);
  const activated = target.phase === "pending" && outcome._tag === "Accepted";
  // @lat: [[subscription#Pending payments and unknown outcomes]]
  // Late settlement preserves attribution, not permission to reopen a closed selection.
  if (target.phase === "pending" || (target.phase === "closed" && evidence.facts._tag === "Paid"))
    yield* record(activated);
  return { outcome, activated };
});

const applyPayment = Effect.fnUntraced(function* <Action>(
  tx: JazzTransaction,
  tables: Tables,
  target: SynzaSubscription,
  terms: StartTerms,
  facts: StartFacts<Action>,
): Effect.fn.Return<
  StartOutcome<Action>,
  ChangedStart | InvalidAllowancePeriod | JazzError | MissingAssignmentTerms | StartConflict
> {
  if (!matchesSelection(target, terms))
    return yield* new ChangedStart({ subscriptionId: terms.subscriptionId });
  if (target.phase === "closed") return { _tag: "Closed" } as const;
  if (target.phase === "accepted" && target.activatedAt && !target.endedAt)
    return { _tag: "Accepted" } as const;
  const source = yield* pendingSource(tx, tables, target, terms);
  if (facts._tag === "Checkout" || facts._tag === "Pending") return facts;
  const now = yield* DateTime.nowAsDate;
  if (facts._tag === "Terminal") {
    yield* closeSelection(tx, tables, target, facts.reason, now);
    return { _tag: "Closed" };
  }
  // @lat: [[subscription#New subscriptions#Activation]]
  if (facts._tag === "Paid") {
    const { accessEndsAt } = facts;
    if (!facts.applied || (accessEndsAt && accessEndsAt <= now)) return { _tag: "Pending" };
    yield* activatePaid(tx, tables, target, now, accessEndsAt, source);
    return { _tag: "Accepted" };
  }
  const problem = invoiceProblem(facts);
  if (problem)
    yield* recordInvoiceProblem(
      tx,
      tables,
      target,
      { ...problem, invoiceId: facts.invoiceId },
      now,
    );
  return facts;
});

// @lat: [[invoice#Payment attention]]
function invoiceProblem(payment: PaymentAttention<unknown>): InvoiceProblem | undefined {
  switch (payment._tag) {
    case "HostedInvoice":
      return payment.condition
        ? { condition: payment.condition, action: "hosted_invoice" }
        : undefined;
    case "Authentication":
      return { condition: "authentication_required", action: "authenticate" };
    case "NoContinuation":
      return payment.condition
        ? { condition: payment.condition, action: "payment_required" }
        : undefined;
    case "FinalizationFailed":
      return { condition: "finalization_failed", action: "correct_finalization" };
  }
}

const pendingSource = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  target: SynzaSubscription,
  terms: StartTerms,
) {
  const refused = () => new ChangedStart({ subscriptionId: target.id });
  if (target.phase !== "pending" || target.activatedAt || target.endedAt || target.accessEndsAt)
    return yield* refused();
  const occupied = yield* occupiedPlans(tx, tables, target.customerId);
  const pending = yield* Effect.fromOption(
    Array.findFirst(occupied, (row) => row.subscription.id === target.id),
    refused,
  );
  if (pending.version.priceCurrency !== terms.currency) return yield* refused();
  return yield* Effect.fromResult(verifySource(occupied, pending, terms.currency));
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const paidStartSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SelectionTables,
  subscriptionId: string,
): Effect.fn.Return<StartSelection, JazzError | ChangedStart> {
  const changed = () => new ChangedStart({ subscriptionId });
  const selected = yield* tx.one(
    tables.synza_subscription
      .where({ id: subscriptionId })
      .include({ planVersion: true, customer: true }),
  );
  const target = yield* Effect.fromOption(selected, changed);
  const {
    customerId,
    planVersionId,
    sourceAssignmentId,
    billingInterval: interval,
    billingIntervalCount: intervalCount,
  } = target;
  const currency = target.planVersion?.priceCurrency;
  if (!target.customer || !interval || !intervalCount || !currency || target.timing !== "immediate")
    return yield* changed();
  if (target.phase === "accepted") {
    const successor = yield* tx.one(
      tables.synza_subscription.where({ sourceAssignmentId: subscriptionId, phase: "pending" }),
    );
    if (!isCurrentStart(target, Option.isSome(successor))) return yield* changed();
  }
  const terms: StartTerms = {
    subscriptionId,
    customerId,
    planVersionId,
    sourceAssignmentId,
    interval,
    intervalCount,
    currency,
  };
  return { target, terms };
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
const closeSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  target: SynzaSubscription,
  reason: "expired" | "canceled",
  now: Date,
) {
  yield* tx.update(tables.synza_subscription, target.id, { phase: "closed" });
  yield* tx.insert(tables.synza_activity_log, {
    kind: "subscription.selection_closed",
    customerId: target.customerId,
    subscriptionId: target.id,
    planVersionId: target.planVersionId,
    recordedAt: now,
    details: { reason },
  });
});

// @lat: [[invoice#Payment attention]]
const recordInvoiceProblem = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  target: SynzaSubscription,
  problem: InvoiceProblem & { readonly invoiceId: string },
  now: Date,
) {
  const kind = "invoice.attention_required";
  const records = yield* tx.all(
    tables.synza_activity_log.where({ subscriptionId: target.id, kind }),
  );
  if (
    records.some(
      (row) =>
        row.details?.invoiceId === problem.invoiceId && row.details.condition === problem.condition,
    )
  )
    return;
  yield* tx.insert(tables.synza_activity_log, {
    kind,
    customerId: target.customerId,
    subscriptionId: target.id,
    planVersionId: target.planVersionId,
    recordedAt: now,
    details: { ...problem },
  });
});

type SelectionTables = Pick<typeof app, "synza_subscription">;
type Tables = Pick<
  typeof app,
  "synza_subscription" | "synza_plan_feature" | "synza_entitlement" | "synza_activity_log"
>;
export interface StartEvidence<Action, E> {
  readonly terms: StartTerms;
  readonly facts: StartFacts<Action>;
  readonly recheck: (tx: JazzTransaction) => Effect.Effect<
    {
      readonly target: SynzaSubscription;
      readonly record: (activated: boolean) => Effect.Effect<void, JazzError>;
    },
    E
  >;
}
export class StaleObservation extends Data.TaggedError("StaleObservation")<{
  subscriptionId: string;
}> {
  // Retry only acceptance conflicts. Keep compound failures and interruptions intact.
  static shouldRefresh(result: Exit.Exit<unknown, unknown>, attempt: number) {
    return (
      attempt < 3 &&
      Exit.isFailure(result) &&
      result.cause.reasons.length === 1 &&
      Option.exists(Exit.findErrorOption(result), (error) => error instanceof StaleObservation)
    );
  }
}
interface StartSelection {
  readonly target: SynzaSubscription;
  readonly terms: StartTerms;
}
export type InvoiceProblem =
  | { readonly condition: "finalization_failed"; readonly action: "correct_finalization" }
  | { readonly condition: "payment_failed"; readonly action: "hosted_invoice" | "payment_required" }
  | {
      readonly condition: "authentication_required";
      readonly action: "hosted_invoice" | "authenticate" | "payment_required";
    };
export interface HostedInvoice {
  readonly invoiceId: string;
  readonly currency: string;
  readonly status: "open";
  readonly totalAmount: number;
  readonly hostedUrl: string;
}
type PaymentCondition = "payment_failed" | "authentication_required" | null;
type PaymentAttention<Action> =
  | { readonly _tag: "FinalizationFailed" }
  | {
      readonly _tag: "HostedInvoice";
      readonly invoice: HostedInvoice;
      readonly condition: PaymentCondition;
    }
  | { readonly _tag: "Authentication"; readonly requiredAction: Action }
  | { readonly _tag: "NoContinuation"; readonly condition: PaymentCondition };
interface Checkout {
  readonly _tag: "Checkout";
  readonly paymentUrl: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
}
type Continuation<Action> =
  | Checkout
  | { readonly _tag: "Pending" }
  | (PaymentAttention<Action> & { readonly invoiceId: string });
export type StartOutcome<Action> = Continuation<Action> | { readonly _tag: "Accepted" | "Closed" };
type StartFacts<Action> =
  | Continuation<Action>
  | { readonly _tag: "Paid"; readonly applied: boolean; readonly accessEndsAt: Date | null }
  | { readonly _tag: "Terminal"; readonly reason: "expired" | "canceled" };
class ChangedStart extends Data.TaggedError("ChangedStart")<{ subscriptionId: string }> {}
