/* Protect Stripe Subscription request identity, refusal evidence and scoped discovery. */
import { Data, Effect, Redacted, Schema } from "effect";
import Stripe from "stripe";

import { options, stripeError } from "#setup/protocol.ts";
import { read, validId, validPage } from "#setup/read.ts";

export type CancellationForm = "end" | "period" | "explicit" | "terminate" | "release";

// Keep the original selection identity across retries of the same End.
export function mutationKey(
  form: CancellationForm,
  created: number,
  id: string,
  revision: number,
  selectionId?: string,
) {
  return `${form}:${created}:${id}:${revision}${selectionId ? `:${selectionId}` : ""}`;
}

const uuid = Schema.is(Schema.String.check(Schema.isUUID()));
export function mutationDetails(key: string | null, id: string) {
  if (!key) return;
  const [form, time, assignment, revision, selectionId, ...extra] = key.split(":");
  const created = Number(time);
  if (
    (form !== "end" &&
      form !== "explicit" &&
      form !== "period" &&
      form !== "terminate" &&
      form !== "release") ||
    !Number.isSafeInteger(created) ||
    created < 0 ||
    assignment !== id ||
    !Number.isSafeInteger(Number(revision)) ||
    Number(revision) < 0 ||
    extra.length ||
    (selectionId !== undefined &&
      ((form !== "end" && form !== "terminate") || !uuid(selectionId))) ||
    mutationKey(form, created, id, Number(revision), selectionId) !== key
  )
    return;
  return {
    form,
    created,
    action: form === "end" || form === "terminate" ? "cancel" : "resume",
    selectionId,
  } as const;
}

export function canRetry(created: number, now: number) {
  return now >= created && now - created < 24 * 60 * 60 * 1000;
}

// @lat: [[stripe#Remote execution and local acceptance]]
export const dispatch = Effect.fnUntraced(function* <A>(
  client: Stripe,
  reference: string,
  policy: { price: string } | { key: string; first: boolean },
  send: (request: Stripe.RequestOptions) => PromiseLike<A>,
) {
  const explicitKey = "key" in policy;
  const request = explicitKey
    ? { ...options, idempotencyKey: policy.key, maxNetworkRetries: 0 }
    : { ...options, idempotencyKey: `subscription:${reference}` };
  // stripe-node can retry a closed connection even with retries disabled. A final
  // validation error says nothing about an earlier attempt. Count only this key.
  let attempts = 0;
  function count(event: Stripe.RequestEvent) {
    if (event.idempotency_key === request.idempotencyKey) attempts++;
  }
  const result = yield* Effect.result(
    Effect.tryPromise({
      try: async () => {
        client.on("request", count);
        try {
          return await send(request);
        } finally {
          client.off("request", count);
        }
      },
      catch: stripeError,
    }),
  );
  if (result._tag === "Success") return result.success;
  const error = result.failure;
  if (
    attempts === 1 &&
    error instanceof Stripe.errors.StripeInvalidRequestError &&
    error.statusCode === 400 &&
    error.code === "resource_missing" &&
    (explicitKey
      ? policy.first && error.param === "id"
      : error.param === "customer" || error.param === policy.price)
  )
    return null;
  return yield* new SubscriptionUnresolved({
    reference,
    reason: explicitKey ? "unconfirmed agreement mutation" : "unconfirmed selection",
    diagnostic: "INVALID_EVIDENCE",
    cause: Redacted.make(error),
  });
});

// @lat: [[stripe#Operation identity and correlation]]
export const uniqueMatch = Effect.fnUntraced(function* <A extends { id: string }>(
  selectionId: string,
  resource: string,
  list: (cursor: string | undefined) => PromiseLike<Stripe.ApiList<A>>,
  matches: (item: A) => boolean,
) {
  let found: A | undefined;
  let cursor: string | undefined;
  const seen = new Set<string>();
  while (true) {
    const page: Stripe.ApiList<A> = yield* read(selectionId, resource, () => list(cursor));
    if (!validPage(page)) return yield* invalidEvidence(selectionId, resource);
    for (const item of page.data) {
      if (!validId(item?.id) || seen.has(item.id))
        return yield* invalidEvidence(selectionId, `${resource} pagination`);
      seen.add(item.id);
      if (!matches(item)) continue;
      if (found) return yield* unresolved(selectionId, `ambiguous ${resource}`);
      found = item;
    }
    if (!page.has_more) break;
    cursor = page.data.at(-1)?.id;
    if (!cursor) return yield* invalidEvidence(selectionId, `${resource} cursor`);
  }
  if (!found) return yield* unresolved(selectionId, `missing ${resource}`);
  return found;
});

export class SubscriptionUnresolved extends Data.TaggedError("SubscriptionUnresolved")<{
  readonly reference: string;
  readonly reason: string;
  readonly diagnostic: "INVALID_EVIDENCE" | "ATTRIBUTION";
  readonly cause?: Redacted.Redacted<unknown>;
}> {}

export class StaleObservation extends Data.TaggedError("StaleObservation")<{
  readonly reference: string;
}> {}

export function unresolved(reference: string, reason: string) {
  return new SubscriptionUnresolved({ reference, reason, diagnostic: "ATTRIBUTION" });
}
export function invalidEvidence(reference: string, reason: string) {
  return new SubscriptionUnresolved({ reference, reason, diagnostic: "INVALID_EVIDENCE" });
}
