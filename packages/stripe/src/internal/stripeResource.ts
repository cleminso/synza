import { Effect, Stream } from "effect";
import { SynzaError } from "synza/effect";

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

export async function completeList<T extends { readonly id: string }>(list: AsyncIterable<T>) {
  const result: T[] = [];
  const ids = new Set<string>();
  // Native SDK iteration follows every page. Duplicate evidence is not additional coverage.
  for await (const value of list) {
    validateListItem(value, ids);
    result.push(value);
  }
  return result;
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

export const stripeListStream = <T>(
  read: () => AsyncIterable<T>,
): Stream.Stream<T, SynzaError> =>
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
