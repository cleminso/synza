/* Await optional host callbacks outside billing acceptance and retries. */
import { Effect, Schema } from "effect";

import type { InvoiceSummary } from "#invoice/list.ts";

interface InvoiceUpdated {
  readonly name: "invoice.updated";
  readonly payload: {
    readonly customerId: string;
    readonly invoice: InvoiceSummary;
  };
}

export type Notify = (event: InvoiceUpdated) => Effect.Effect<void>;

function callback<Input>() {
  return Schema.optional(
    Schema.declare(
      (value): value is (input: Input) => void | Promise<void> => typeof value === "function",
    ),
  );
}

// @lat: [[webhook#Register handlers]]
export const handlers = Schema.Struct({
  "invoice.updated": callback<{ readonly payload: InvoiceUpdated["payload"] }>(),
  "*": callback<{ readonly event: InvoiceUpdated }>(),
});

// @lat: [[webhook#Handler execution]]
export const notify = Effect.fnUntraced(function* (
  on: typeof handlers.Type | undefined,
  event: InvoiceUpdated,
) {
  if (!on) return;
  const named = on[event.name];
  const wildcard = on["*"];
  // Dates remain mutable even in a readonly payload.
  if (named)
    yield* invoke(event.name, () =>
      named({ payload: wildcard ? structuredClone(event.payload) : event.payload }),
    );
  if (wildcard) yield* invoke("*", () => wildcard({ event }));
});

function invoke(handler: string, run: () => void | Promise<void>) {
  return Effect.tryPromise(async () => run()).pipe(
    Effect.catch(() => Effect.logWarning("Host handler failed", { handler })),
  );
}
