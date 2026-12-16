/* Verify Direct payments and preserve their Stripe links across retries. */
import { Cause, Data, Effect, Redacted, Result } from "effect";
import type { JazzDb, JazzError, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { AcceptanceUnknown, billingTransaction } from "synza/provider";

import type { app } from "#jazz/bindings/jazz.generated.ts";
import { invalidResponse } from "#setup/read.ts";
import { LostClaim, UnknownAcceptance } from "#webhook/processing.ts";

import {
  checkLinks,
  directBinding,
  recheckStart,
  recordStart,
  saveDirectLinks,
} from "./binding.ts";
import type { BindingTables, StartBinding } from "./binding.ts";
import { createDirect } from "./requests.ts";
import type { DirectLinks, DirectPermission } from "./requests.ts";
import {
  initialInvoice,
  initialPayment,
  verifyDirectSubscription,
  verifyInitialInvoice,
} from "./verification.ts";

export function directPayments(db: JazzDb, tables: BindingTables, client: Stripe) {
  const accepted = { _tag: "Current" } as const;
  const load = (subscriptionId: string) =>
    billingTransaction(db, (tx) => directBinding(tx, tables, subscriptionId));
  const persist = (work: (tx: JazzTransaction) => ReturnType<typeof saveDirectLinks>) =>
    billingTransaction(db, work);

  // @lat: [[stripe#Remote execution and local acceptance]]
  const dispatchDirect = Effect.fnUntraced(function* (permission: DirectPermission) {
    const { subscriptionId } = permission;
    const created = yield* Effect.result(createDirect(client, permission));
    if (Result.isFailure(created))
      return yield* afterProviderFailure(subscriptionId, created.failure);
    const { links, invalidInvoice } = created.success;
    // Preserve the verified Subscription even if its invoice link is unusable.
    const snapshot = yield* billingTransaction(db, (tx) =>
      saveDirectLinks(tx, tables, permission, links),
    ).pipe(Effect.mapError((error) => linksFailed(subscriptionId, links, error)));
    if (invalidInvoice && snapshot.target.phase !== "accepted")
      return yield* invalidResponse(links.stripeSubscriptionId, "latest_invoice");
    return yield* verifyDirect(snapshot);
  });

  // @lat: [[subscription#Pending payments and unknown outcomes]]
  const verifyDirect = Effect.fnUntraced(
    function* (original: StartBinding) {
      if (original.target.phase === "accepted") return accepted;
      const verified = yield* verifyInitial(client, original, tables, persist);
      return yield* resolvePayment(client, original, verified, tables, persist);
    },
    (effect, original) =>
      effect.pipe(
        Effect.catchTag(
          ["DirectMismatch", "InvalidStripeResponse", "StripeReadFailed", "UnresolvedDirectStart"],
          (error) => afterProviderFailure(original.terms.subscriptionId, error),
        ),
      ),
  );

  const afterProviderFailure = Effect.fnUntraced(function* <E>(subscriptionId: string, error: E) {
    const current = yield* load(subscriptionId).pipe(
      Effect.onErrorFilter(Cause.findError, () => Effect.fail(error)),
    );
    if (current.target.phase === "accepted") return accepted;
    return yield* Effect.fail(error);
  });
  const continueDirect = (subscriptionId: string) =>
    load(subscriptionId).pipe(Effect.flatMap(verifyDirect));
  return { dispatchDirect, continueDirect };
}

type PersistLinks<E> = (
  work: (tx: JazzTransaction) => ReturnType<typeof saveDirectLinks>,
) => Effect.Effect<StartBinding, E>;

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const verifyInitial = Effect.fnUntraced(function* <E>(
  client: Stripe,
  original: StartBinding,
  tables: BindingTables,
  persist: PersistLinks<E>,
) {
  const { subscription, applied } = yield* verifyDirectSubscription(client, original);
  const { accessEndsAt, ...links } = applied;
  const recovered = { stripeSubscriptionId: subscription.id, stripeInvoiceId: null };
  const invoice = yield* initialInvoice(client, original, subscription).pipe(
    Effect.catchTag("StripeReadFailed", (error) =>
      retainAfterFailure(original, tables, persist, recovered, error),
    ),
  );
  yield* Effect.fromResult(verifyInitialInvoice(original, invoice, subscription.id));
  return { invoice, accessEndsAt, links: { ...links, stripeInvoiceId: invoice.id } };
});
type VerifiedInitial = Effect.Success<ReturnType<typeof verifyInitial>>;

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const resolvePayment = Effect.fnUntraced(function* <E>(
  client: Stripe,
  original: StartBinding,
  verified: VerifiedInitial,
  tables: BindingTables,
  persist: PersistLinks<E>,
) {
  const { invoice, links } = verified;
  const { stripeCustomerId, terms } = original;
  const payment = yield* Effect.result(
    initialPayment(client, invoice, stripeCustomerId, links.status),
  );
  if (Result.isSuccess(payment))
    return {
      _tag: "Verified",
      terms,
      facts:
        payment.success._tag === "Paid"
          ? { ...payment.success, accessEndsAt: verified.accessEndsAt }
          : { ...payment.success, invoiceId: links.stripeInvoiceId },
      recheck: (tx: JazzTransaction) => checkObservation(tx, tables, original, links),
    } as const;
  const recovered = {
    stripeSubscriptionId: links.stripeSubscriptionId,
    stripeInvoiceId: invoice.id,
  };
  return yield* retainAfterFailure(original, tables, persist, recovered, payment.failure);
});

// A failed read must not force recovery through mutable metadata again.
const retainAfterFailure = Effect.fnUntraced(function* <E>(
  original: StartBinding,
  tables: BindingTables,
  persist: PersistLinks<E>,
  recovered: DirectLinks,
  failure: Effect.Error<ReturnType<typeof initialPayment>>,
) {
  const { binding, stripeCustomerId, stripePriceId, terms } = original;
  if (!binding.stripeSubscriptionId || (recovered.stripeInvoiceId && !binding.stripeInvoiceId)) {
    const owner = { subscriptionId: terms.subscriptionId, stripeCustomerId, stripePriceId };
    yield* persist((tx) => saveDirectLinks(tx, tables, owner, recovered)).pipe(
      Effect.mapError((error) =>
        error instanceof LostClaim
          ? error
          : linksFailed(terms.subscriptionId, recovered, error, failure),
      ),
    );
  }
  return yield* failure;
});

function linksFailed<E>(
  subscriptionId: string,
  links: DirectLinks,
  error: E,
  readFailure?: Effect.Error<ReturnType<typeof initialPayment>>,
) {
  const unknown = error instanceof AcceptanceUnknown || error instanceof UnknownAcceptance;
  return new DirectLinksFailed<E | JazzError>({
    subscriptionId,
    links,
    outcome: unknown ? "unknown" : "not_saved",
    cause: unknown ? error.cause : Redacted.make(error),
    readFailure: readFailure && Redacted.make(readFailure),
  });
}

// @lat: [[webhookProcessing#Concurrency and ordering]]
const checkObservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: BindingTables,
  original: StartBinding,
  links: VerifiedInitial["links"],
) {
  const current = yield* recheckStart(tx, tables, original);
  yield* checkLinks(tx, tables, current, links.stripeSubscriptionId, links.stripeInvoiceId);
  return recordStart(tx, tables, current, links);
});

export type DirectTables = BindingTables &
  Pick<typeof app, "synza_plan_feature" | "synza_entitlement" | "synza_activity_log">;
export class DirectLinksFailed<E> extends Data.TaggedError("DirectLinksFailed")<{
  subscriptionId: string;
  links: DirectLinks;
  outcome: "unknown" | "not_saved";
  cause: Redacted.Redacted<E>;
  readFailure?: Redacted.Redacted<Effect.Error<ReturnType<typeof initialPayment>>>;
}> {}
