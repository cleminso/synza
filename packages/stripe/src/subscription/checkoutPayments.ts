/* Continue the original subscription Checkout Session without dispatching a second payment. */
import { Cause, Data, Effect, Redacted, Result } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { AcceptanceUnknown, billingTransaction } from "synza/provider";

import { resolveInvoicePayment } from "#invoice/payment.ts";
import { LostClaim, UnknownAcceptance } from "#webhook/processing.ts";

import { checkLinks, recheckStart, recordStart, startBinding } from "./binding.ts";
import type { BindingTables, StartBinding } from "./binding.ts";
import { verifySession, linkedTerms, settlement, CheckoutMismatch } from "./checkout.ts";
import { createCheckout, readInvoice } from "./requests.ts";
import type { CheckoutPermission } from "./requests.ts";
import { verifyInitialInvoice } from "./verification.ts";
import type { AppliedTerms } from "./verification.ts";

export function checkoutPayments(db: JazzDb, tables: BindingTables, client: Stripe) {
  const load = (subscriptionId: string) =>
    billingTransaction(db, (tx) => startBinding(tx, tables, subscriptionId));

  // @lat: [[stripe#Remote execution and local acceptance]]
  const dispatchCheckout = Effect.fnUntraced(function* (permission: CheckoutPermission) {
    const { subscriptionId } = permission;
    const created = yield* Effect.result(createCheckout(client, permission));
    if (Result.isFailure(created)) return yield* afterFailure(subscriptionId, created.failure);
    const sessionId = created.success;
    // Preserve the Session even if its line items or Subscription cannot be read.
    const original = yield* billingTransaction(db, (tx) =>
      saveSession(tx, tables, permission, sessionId),
    ).pipe(Effect.mapError((error) => linkFailure(subscriptionId, sessionId, error)));
    return yield* inspect(original);
  });

  const inspect = Effect.fnUntraced(function* (original: StartBinding) {
    const { subscriptionId } = original.terms;
    if (original.target.phase === "accepted") return { _tag: "Current" } as const;
    const verified = yield* Effect.result(
      verifyCheckout(client, tables, original, (work) => billingTransaction(db, work)),
    );
    if (Result.isFailure(verified)) return yield* afterFailure(subscriptionId, verified.failure);
    return verified.success.evidence;
  });

  const afterFailure = Effect.fnUntraced(function* <E>(subscriptionId: string, error: E) {
    const current = yield* load(subscriptionId).pipe(
      Effect.onErrorFilter(Cause.findError, () => Effect.fail(error)),
    );
    if (current.target.phase === "accepted") return { _tag: "Current" } as const;
    return yield* Effect.fail(error);
  });
  const continueCheckout = (subscriptionId: string) =>
    load(subscriptionId).pipe(Effect.flatMap(inspect));
  return { dispatchCheckout, continueCheckout };
}

// @lat: [[stripe#Verification by operation]]
export const verifyCheckout = Effect.fnUntraced(function* <E>(
  client: Stripe,
  tables: BindingTables,
  original: StartBinding,
  persist: (
    work: (tx: JazzTransaction) => ReturnType<typeof saveSession>,
  ) => Effect.Effect<StartBinding, E>,
  eventInvoiceId?: string,
) {
  const { terms, binding, stripeCustomerId, stripePriceId } = original;
  const { subscriptionId } = terms;
  const { sessionId, session, stripeSubscriptionId, stripeInvoiceId } = yield* verifySession(
    client,
    original,
    eventInvoiceId,
  );
  const owner = { subscriptionId, stripeCustomerId, stripePriceId };
  const retain = (links?: InvoiceLinks, readFailure?: PaymentReadFailure) =>
    persist((tx) => saveSession(tx, tables, owner, sessionId, links)).pipe(
      Effect.mapError((error) =>
        error instanceof LostClaim
          ? error
          : linkFailure(subscriptionId, sessionId, error, links, readFailure),
      ),
    );
  // Recovery must not depend on another successful list query after a failed related read.
  if (!binding.stripeCheckoutSessionId) yield* retain();
  const applied = yield* linkedTerms(client, original, session, stripeSubscriptionId);
  const result = settlement(session, applied);
  if (result._tag === "Failure") return yield* result.failure;
  const payment = result.success;
  const unpaid = payment._tag === "Unpaid";
  const observation =
    applied && stripeInvoiceId && (eventInvoiceId || unpaid)
      ? yield* inspectInvoice({
          stripeSubscriptionId: applied.stripeSubscriptionId,
          stripeInvoiceId,
        })
      : null;
  const facts = unpaid ? (observation?.continuation ?? ({ _tag: "Pending" } as const)) : payment;
  const snapshot = binding.stripeCheckoutSessionId
    ? original
    : { ...original, binding: { ...binding, stripeCheckoutSessionId: sessionId } };
  return {
    sessionId,
    applied,
    invoice: observation?.invoice,
    evidence: {
      _tag: "Verified",
      terms,
      facts,
      recheck: (tx: JazzTransaction) =>
        recheckCheckout(tx, tables, snapshot, sessionId, applied, stripeInvoiceId),
    },
  } as const;

  // @lat: [[stripe#Operation identity and correlation]]
  function inspectInvoice(links: InvoiceLinks) {
    // Keep Session links on a failed read, not on contradictory invoice evidence.
    const failedRead = (error: PaymentReadFailure) =>
      binding.stripeSubscriptionId && binding.stripeInvoiceId
        ? Effect.fail(error)
        : retain(links, error).pipe(Effect.andThen(Effect.fail(error)));
    return Effect.gen(function* () {
      const invoice = yield* readInvoice(client, links.stripeInvoiceId).pipe(
        Effect.catchTag("StripeReadFailed", failedRead),
      );
      yield* Effect.fromResult(verifyInitialInvoice(original, invoice, links.stripeSubscriptionId));
      // @lat: [[invoice#Payment attention]]
      // Only the Session can prove Checkout settlement.
      if (!unpaid || (invoice.status !== "open" && invoice.status !== "draft"))
        return { invoice, continuation: null };
      const action = yield* resolveInvoicePayment(client, invoice, stripeCustomerId).pipe(
        Effect.catch(failedRead),
      );
      return { invoice, continuation: { ...action, invoiceId: invoice.id } };
    });
  }
});

// @lat: [[storage#Acceptance composition]]
const recheckCheckout = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: BindingTables,
  original: StartBinding,
  sessionId: string,
  applied: AppliedTerms | null,
  stripeInvoiceId: string | null,
) {
  const current = yield* recheckStart(tx, tables, original);
  yield* checkSession(tx, tables, current, sessionId);
  if (applied)
    yield* checkLinks(tx, tables, current, applied.stripeSubscriptionId, stripeInvoiceId);
  const links = applied
    ? {
        stripeSubscriptionId: applied.stripeSubscriptionId,
        stripeSubscriptionItemId: applied.stripeSubscriptionItemId,
        currentPeriodStartAt: applied.currentPeriodStartAt,
        currentPeriodEndAt: applied.currentPeriodEndAt,
        status: applied.status,
        stripeInvoiceId,
      }
    : {};
  return recordStart(tx, tables, current, { ...links, stripeCheckoutSessionId: sessionId });
});

// @lat: [[stripe#Remote execution and local acceptance]]
const saveSession = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: BindingTables,
  owner: Pick<CheckoutPermission, "subscriptionId" | "stripeCustomerId" | "stripePriceId">,
  sessionId: string,
  links?: InvoiceLinks,
) {
  const { subscriptionId } = owner;
  const current = yield* startBinding(tx, tables, subscriptionId);
  if (
    current.stripeCustomerId !== owner.stripeCustomerId ||
    current.stripePriceId !== owner.stripePriceId
  )
    return yield* new CheckoutMismatch({ subscriptionId, sessionId, field: "owner or Price" });
  yield* checkSession(tx, tables, current, sessionId);
  if (links)
    yield* checkLinks(tx, tables, current, links.stripeSubscriptionId, links.stripeInvoiceId);
  else if (current.binding.stripeCheckoutSessionId) return current;
  const patch = { stripeCheckoutSessionId: sessionId, ...links };
  yield* tx.update(tables.synza_stripe_subscription, current.binding.id, patch);
  return { ...current, binding: { ...current.binding, ...patch } };
});

type InvoiceLinks = { stripeSubscriptionId: string; stripeInvoiceId: string };
type PaymentReadFailure = Effect.Error<ReturnType<typeof resolveInvoicePayment>>;
function linkFailure<E>(
  subscriptionId: string,
  sessionId: string,
  error: E,
  links?: InvoiceLinks,
  readFailure?: PaymentReadFailure,
) {
  const unknown = error instanceof AcceptanceUnknown || error instanceof UnknownAcceptance;
  return new CheckoutLinkFailed({
    subscriptionId,
    sessionId,
    links,
    readFailure: readFailure && Redacted.make(readFailure),
    outcome: unknown ? "unknown" : "not_saved",
    cause: unknown ? error.cause : Redacted.make(error),
  });
}
export class CheckoutLinkFailed extends Data.TaggedError("CheckoutLinkFailed")<{
  subscriptionId: string;
  sessionId: string;
  links?: InvoiceLinks;
  readFailure?: Redacted.Redacted<PaymentReadFailure>;
  outcome: "unknown" | "not_saved";
  cause: Redacted.Redacted<unknown>;
}> {}

const checkSession = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: BindingTables,
  current: StartBinding,
  sessionId: string,
) {
  const rows = yield* tx.all(
    tables.synza_stripe_subscription.where({ stripeCheckoutSessionId: sessionId }),
  );
  const { binding, terms } = current;
  if (
    binding.paymentRoute !== "checkout" ||
    (binding.stripeCheckoutSessionId && binding.stripeCheckoutSessionId !== sessionId) ||
    rows.some((row) => row.id !== binding.id)
  )
    return yield* new CheckoutMismatch({
      subscriptionId: terms.subscriptionId,
      sessionId,
      field: "Session binding",
    });
});
