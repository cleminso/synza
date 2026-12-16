/* Verify Direct payments and preserve their Stripe links across retries. */
import { Cause, Data, Effect, Redacted, Result } from "effect";
import type { JazzDb, JazzError, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { AcceptanceUnknown, billingTransaction } from "synza/jazz";
import { StaleObservation } from "synza/plugin";

import type { app } from "#jazz/bindings/jazz.generated.ts";
import { invalidResponse } from "#setup/read.ts";
import { LostClaim, UnknownAcceptance } from "#webhook/processing.ts";

import { checkLinks, directBinding, DirectBindingConflict, saveDirectLinks } from "./binding.ts";
import type { BindingTables, DirectBinding } from "./binding.ts";
import { createDirect } from "./requests.ts";
import type { DirectLinks, DirectPermission } from "./requests.ts";
import { initialPayment, verifyInitial } from "./verification.ts";
import type { VerifiedInitial } from "./verification.ts";

export function directPayments(db: JazzDb, tables: BindingTables, client: Stripe) {
  const accepted = { _tag: "Current" } as const;
  const load = (subscriptionId: string) =>
    billingTransaction(db, (tx) => directBinding(tx, tables, subscriptionId));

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
    function* (original: DirectBinding) {
      if (original.target.phase === "accepted") return accepted;
      const verified = yield* verifyInitial(client, original);
      return yield* resolvePayment(client, verified, tables, (work) =>
        billingTransaction(db, work),
      );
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

// @lat: [[subscription#Pending payments and unknown outcomes]]
export const resolvePayment = Effect.fnUntraced(function* <E>(
  client: Stripe,
  verified: VerifiedInitial,
  tables: BindingTables,
  persist: (
    work: (tx: JazzTransaction) => ReturnType<typeof saveDirectLinks>,
  ) => Effect.Effect<DirectBinding, E>,
) {
  const { invoice, links, original } = verified;
  const { binding, stripeCustomerId, stripePriceId, terms } = original;
  const payment = yield* Effect.result(
    initialPayment(client, invoice, stripeCustomerId, links.status),
  );
  if (Result.isSuccess(payment))
    return {
      _tag: "Verified",
      terms,
      facts: {
        payment: payment.success,
        invoiceId: links.stripeInvoiceId,
        accessEndsAt: verified.accessEndsAt,
      },
      recheck: (tx: JazzTransaction) => checkObservation(tx, tables, verified),
    } as const;
  // Successful observations save these links with acceptance. A failed payment
  // read must not force recovery through mutable metadata again.
  if (!binding.stripeSubscriptionId || !binding.stripeInvoiceId) {
    const owner = { subscriptionId: terms.subscriptionId, stripeCustomerId, stripePriceId };
    const recovered = {
      stripeSubscriptionId: links.stripeSubscriptionId,
      stripeInvoiceId: invoice.id,
    };
    yield* persist((tx) => saveDirectLinks(tx, tables, owner, recovered)).pipe(
      Effect.mapError((error) =>
        error instanceof LostClaim
          ? error
          : linksFailed(terms.subscriptionId, recovered, error, payment.failure),
      ),
    );
  }
  return yield* payment.failure;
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
  { original, links }: VerifiedInitial,
) {
  const { subscriptionId } = original.terms;
  const current = yield* directBinding(tx, tables, subscriptionId);
  const { binding } = current;
  if (
    binding.id !== original.binding.id ||
    binding.stripeCustomerMappingId !== original.binding.stripeCustomerMappingId ||
    current.stripeCustomerId !== original.stripeCustomerId ||
    current.stripePriceId !== original.stripePriceId
  )
    return yield* new DirectBindingConflict({ subscriptionId });
  yield* checkLinks(tx, tables, current, links.stripeSubscriptionId, links.stripeInvoiceId);
  if (
    binding.observationRevision !== original.binding.observationRevision ||
    binding.stripeSubscriptionId !== original.binding.stripeSubscriptionId ||
    binding.stripeInvoiceId !== original.binding.stripeInvoiceId
  )
    return yield* new StaleObservation({ subscriptionId });
  return {
    target: current.target,
    record: (activated: boolean) =>
      tx
        .update(tables.synza_stripe_subscription, binding.id, {
          ...links,
          observationRevision: binding.observationRevision + 1,
          ...(activated
            ? { currentAssignmentId: current.target.id, pendingSubscriptionId: null }
            : {}),
        })
        .pipe(Effect.asVoid),
  };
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
