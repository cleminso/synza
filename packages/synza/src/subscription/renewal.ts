/* Authorize renewal changes against the exact paid assignment and future action. */
import { Cause, Effect, Equal } from "effect";

import { commands } from "#api/commands.ts";
import type { BrowserCommand } from "#api/commands.ts";
import { SynzaError } from "#api/error.ts";
import type { ProviderFailure } from "#api/failure.ts";
import { defineEndpoint } from "#api/http.ts";
import { notifyCustomer } from "#api/notifications.ts";
import { defineOperation } from "#api/operation.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";
import type { SynzaOptions } from "#setup/options.ts";
import type { Agreement, RenewalEvidence, ReplacementTerms } from "#setup/provider.ts";

import { readRenewal, readRenewalRequest } from "./api.ts";
import type { RenewalInput } from "./api.ts";
import { readSubscriber } from "./read.ts";
import { renewalResults } from "./response.ts";
import { selectRenewal } from "./selection.ts";

type Action = "cancel" | "resume";
export type Subscriber =
  | { kind: "trusted" }
  | {
      kind: "http";
      customer: SynzaCustomer;
      authorize: (permission: {
        action: Action;
        planId: string;
      }) => Effect.Effect<void, SynzaError>;
    };

const cancellation = renewal(commands.cancel);
const resumption = renewal(commands.resume);
export const cancel = Object.assign(cancellation.trusted, defineEndpoint(cancellation.http));
export const resume = Object.assign(resumption.trusted, defineEndpoint(resumption.http));

function renewal<A extends Action>(command: BrowserCommand<A>) {
  const { action } = command;
  return {
    trusted: defineOperation(readRenewal)(
      Effect.fn(action)((ctx: BillingContext, input: RenewalInput) => renew(ctx, action, input)),
    ),
    http: {
      command,
      input: readRenewalRequest,
      execute: (
        ctx: BillingContext,
        input: RenewalInput,
        { caller }: { caller: { customer: SynzaCustomer } },
      ) => renew(ctx, action, input, caller.customer.id),
    },
  };
}

// @lat: [[subscription#Resume]]
const renew = Effect.fnUntraced(function* <A extends Action>(
  ctx: BillingContext,
  action: A,
  input: RenewalInput,
  nativeId?: string,
) {
  const agreement = yield* readAgreement(ctx, input, nativeId);
  const result = yield* ctx.provider.subscription[action](agreement);
  yield* confirm(ctx, result, action === "cancel" ? "end" : "clear");
  if (result.changed) yield* notifyCustomer(ctx, result.changed);
  return { ...renewalResults[action] };
});

type PaidPlan = { agreement: Agreement; planId: string };

// @lat: [[subscription#Cancel and move to Free]]
export const moveToFree = Effect.fnUntraced(function* (
  ctx: BillingContext,
  caller: Subscriber,
  plan: PaidPlan,
) {
  yield* authorize(ctx, caller, plan, "cancel");
  const result = yield* ctx.provider.subscription.cancel(plan.agreement);
  const { changed } = yield* confirm(ctx, result, "end");
  return { outcome: { ...renewalResults.cancel, paymentUrl: null }, changed };
});

// @lat: [[subscription#Subscription command decisions]]
export function paidChange(agreement: Agreement, planId: string, terms: ReplacementTerms) {
  const { cutoff, replacementId, selection } = agreement;
  const withdraw = cutoff !== undefined || !!replacementId || !!selection.current;
  return { kind: "change", agreement, planId, terms, withdraw } as const;
}

// @lat: [[subscription#Change a Plan#Paid change admission]]
export const changePlan = Effect.fnUntraced(function* <O extends SynzaOptions>(
  ctx: BillingContext<O>,
  caller: Subscriber,
  plan: ReturnType<typeof paidChange>,
) {
  const { agreement, terms } = plan;
  const provider = ctx.provider.subscription;
  let clearance;
  if (plan.withdraw) {
    yield* authorize(ctx, caller, plan, "resume");
    const result = yield* provider.withdraw(agreement, terms.timing);
    clearance = yield* confirm(ctx, result, "clear");
  }

  // @lat: [[webhook#Handler execution]]
  // Clearance survives refusal. Do not wait for a handler between provider calls.
  const source = { ...agreement, priceId: clearance?.sourcePriceId };
  const purchase = () =>
    terms.timing === "immediate"
      ? provider.upgrade(source, terms)
      : provider.scheduleChange(source, terms);
  if (!clearance?.changed) return yield* purchase();
  const changed = clearance.changed;
  const { outcome } = yield* Effect.suspend(purchase).pipe(
    Effect.tapCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      () => notifyCustomer(ctx, changed),
    ),
  );
  return { outcome, changed };
});

// @lat: [[authorization#Host boundary]]
const authorize = Effect.fnUntraced(function* (
  ctx: BillingContext,
  caller: Subscriber,
  { agreement, planId }: PaidPlan,
  action: Action,
) {
  if (caller.kind === "trusted") return;
  yield* caller.authorize({ action, planId });
  const { customerId, id } = caller.customer;
  yield* readAgreement(ctx, { customerId, planId }, id, agreement);
});

// @lat: [[billingApi#Customer resolution]]
const readAgreement = Effect.fnUntraced(function* (
  ctx: BillingContext,
  { customerId, planId }: RenewalInput,
  nativeId: string | undefined,
  approved?: Agreement,
) {
  let original = approved;
  return yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const { owner, selections } = yield* readSubscriber(tx, ctx.tables, customerId);
      if (nativeId !== undefined && nativeId !== owner?.id)
        return yield* Effect.fail(new SynzaError("CONFLICT"));
      const source = selections.find(
        (row) => row.phase === "accepted" && row.planVersion.planId === planId,
      );
      if (!owner || !source)
        return yield* Effect.fail(new SynzaError(original ? "CONFLICT" : "NOT_FOUND"));
      const agreement = yield* Effect.fromResult(
        selectRenewal(selections, source, approved?.selection.requested),
      );
      original ??= agreement;
      if (!Equal.equals(agreement, original)) return yield* Effect.fail(new SynzaError("CONFLICT"));
      return agreement;
    }),
  );
});

const confirm = Effect.fnUntraced(function* (
  ctx: BillingContext,
  result: RenewalEvidence | { changed: string; failure: ProviderFailure },
  expected: "end" | "clear",
) {
  if (!("failure" in result) && result.outcome === expected) return result;
  if (result.changed) yield* notifyCustomer(ctx, result.changed);
  if ("failure" in result) return yield* Effect.fail(result.failure);
  return yield* Effect.fail(
    new SynzaError(result.outcome === "unknown" ? "OUTCOME_UNKNOWN" : "CONFLICT"),
  );
});
