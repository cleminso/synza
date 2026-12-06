import { Effect, Stream } from "effect";

import { SynzaError } from "synza/error";

export function resourceId(value: string | { readonly id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}

function requireEvidence(condition: unknown): asserts condition {
  if (!condition)
    throw new SynzaError({
      code: "OUTCOME_UNKNOWN",
      message: "Stripe did not establish qualifying subscription activation evidence.",
    });
}

export function amount(value: number | null | undefined): bigint {
  requireEvidence(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return BigInt(value);
}

export function signedAmount(value: number): bigint {
  requireEvidence(Number.isSafeInteger(value));
  return BigInt(value);
}

export function instant(seconds: number): string {
  requireEvidence(Number.isSafeInteger(seconds) && seconds >= 0);
  const date = new Date(seconds * 1000);
  requireEvidence(Number.isFinite(date.getTime()));
  return date.toISOString();
}

function validateListItem(value: { readonly id: string }, ids: Set<string>) {
  requireEvidence(typeof value.id === "string" && value.id.length > 0 && !ids.has(value.id));
  ids.add(value.id);
}

const invalidEvidence = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Stripe did not establish qualifying subscription activation evidence.",
  });

export const stripeListStream = <T>(read: () => AsyncIterable<T>): Stream.Stream<T, SynzaError> =>
  Stream.unwrap(
    Effect.try({
      try: () => {
        const iterator = read()[Symbol.asyncIterator]();
        const normalized: AsyncIterator<T> = {
          next: () => Promise.resolve(iterator.next()),
        };
        const close = iterator.return?.bind(iterator);
        // Stripe's iterator return() returns a plain object. Native Stream cleanup
        // expects a Promise, including when next() is still in flight.
        if (close) normalized.return = () => Promise.resolve(close());
        return Stream.fromAsyncIterable(
          { [Symbol.asyncIterator]: () => normalized },
          invalidEvidence,
        );
      },
      catch: invalidEvidence,
    }),
  ).pipe(
    // The native stream closes the iterator with a finalizer. Keep malformed
    // iterator setup and rejected return() calls in the same evidence failure channel.
    Stream.catchDefect(() => Stream.fail(invalidEvidence())),
  );

export const completeListEffect = Effect.fnUntraced(function* <T extends { readonly id: string }>(
  read: () => AsyncIterable<T>,
): Effect.fn.Return<T[], SynzaError> {
  const ids = new Set<string>();
  // Keep each SDK pull in the caller's interruption scope. An in-flight request
  // can finish, but interruption must not advance another page or dependent read.
  return yield* stripeListStream(read).pipe(
    Stream.tap((value) =>
      Effect.try({
        try: () => validateListItem(value, ids),
        catch: invalidEvidence,
      }),
    ),
    Stream.runCollect,
    // Iterator finalizers can fail while this consumer's scope closes.
    Effect.catchDefect(() => Effect.fail(invalidEvidence())),
  );
});

// @lat: [[stripe#Payment coverage evidence]]
// Embedded pages and remaining pages form one collection, not an atomic resource snapshot.
export const completeEmbeddedListEffect = Effect.fnUntraced(function* <
  T extends { readonly id: string },
>(
  embedded: { readonly data: readonly T[]; readonly has_more: boolean } | null | undefined,
  sufficient: (item: T) => boolean,
  read: (startingAfter?: string) => AsyncIterable<T>,
): Effect.fn.Return<T[], SynzaError> {
  const prefix = yield* Effect.try({
    try: () => {
      if (
        !embedded ||
        !Array.isArray(embedded.data) ||
        typeof embedded.has_more !== "boolean" ||
        !embedded.data.every(sufficient)
      )
        return undefined;
      const ids = new Set<string>();
      for (const item of embedded.data) validateListItem(item, ids);
      requireEvidence(!embedded.has_more || embedded.data.length > 0);
      return [...embedded.data];
    },
    catch: invalidEvidence,
  });
  if (!prefix) return yield* completeListEffect(() => read());
  if (embedded!.has_more === false) return prefix;
  const remaining = yield* completeListEffect(() => read(prefix.at(-1)!.id));
  return yield* Effect.try({
    try: () => {
      const ids = new Set(prefix.map((item) => item.id));
      for (const item of remaining) validateListItem(item, ids);
      return [...prefix, ...remaining];
    },
    catch: invalidEvidence,
  });
});
