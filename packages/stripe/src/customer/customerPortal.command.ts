import { DateTime, Effect, Schema } from "effect";
import Stripe from "stripe";
import { SynzaError } from "synza/effect";
import { makeStripeClient } from "../internal/stripeClient.ts";
import { stripeRequestOptions } from "../internal/stripeRequest.ts";
import {
  customerTransaction,
  readAssociation,
  requireCustomer,
  unknownOutcome,
  type StripeCustomerOptions,
} from "./customer.storage.ts";
import { synchronizeCustomer } from "./syncStripeCustomer.command.ts";

const SessionSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  object: Schema.Literal("billing_portal.session"),
  customer: Schema.String,
  return_url: Schema.String,
  livemode: Schema.Boolean,
  url: Schema.URLFromString.check(
    Schema.makeFilter(
      (url) => url.protocol === "https:" && url.username === "" && url.password === "",
    ),
  ),
});
const unconfirmedSession = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Stripe portal-session creation is unconfirmed.",
  });

const readPortalAssociation = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  customerRowId: string,
) {
  // @lat: [[storage#Customer removal acceptance]]
  // Active state and association order admission against removal,
  // not the remote send or the lifetime of an issued navigation URL.
  return yield* customerTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      yield* requireCustomer(tx, options.tables, customerRowId, null);
      const association = yield* readAssociation(tx, options.tables, customerRowId);
      if (association?.removalCleanup) {
        return yield* unknownOutcome("Stripe Customer cleanup has started.");
      }
      return association?.stripeCustomerId;
    }),
  ).pipe(Effect.mapError((error) => new SynzaError(error)));
});

// @lat: [[openCustomerPortal]]
// Only association recovery is durable. Each explicit portal open is independent.
export const createStripeCustomerPortalSession = Effect.fnUntraced(function* (
  options: StripeCustomerOptions & { readonly livemode: boolean },
  customerRowId: string,
  returnUrl: string,
) {
  let stripeCustomerId = yield* readPortalAssociation(options, customerRowId);
  if (!stripeCustomerId) {
    yield* synchronizeCustomer(options, customerRowId).pipe(
      Effect.mapError((error) => new SynzaError(error)),
    );
    stripeCustomerId = yield* readPortalAssociation(options, customerRowId);
  }
  if (!stripeCustomerId) {
    return yield* Effect.fail(unconfirmedSession());
  }
  const requestId = crypto.randomUUID();
  const firstAttemptAt = (yield* DateTime.nowAsDate).toISOString();
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig, { firstAttemptAt });
  const session = yield* Effect.tryPromise({
    try: () =>
      stripe.billingPortal.sessions.create(
        { customer: stripeCustomerId, return_url: returnUrl },
        { ...stripeRequestOptions, idempotencyKey: requestId },
      ),
    catch: (cause) =>
      cause instanceof Stripe.errors.StripeError &&
      [400, 401, 403, 404].includes(cause.statusCode ?? 0)
        ? new SynzaError({ code: "SERVICE_UNAVAILABLE", message: "Stripe rejected portal access." })
        : unconfirmedSession(),
  });
  const verified = yield* Schema.decodeUnknownEffect(SessionSchema)(session).pipe(
    Effect.mapError(unconfirmedSession),
  );
  if (
    verified.customer !== stripeCustomerId ||
    verified.return_url !== returnUrl ||
    verified.livemode !== options.livemode
  ) {
    return yield* Effect.fail(unconfirmedSession());
  }
  return { url: verified.url.href };
});
