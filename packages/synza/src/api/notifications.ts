/* Await optional host callbacks outside billing acceptance and retries. */
import { Effect, Option, Schema } from "effect";

import { subscriptionSummaries } from "#customer/subscriptions.ts";
import type { Observations, SubscriptionSummary } from "#customer/subscriptions.ts";
import type { InvoiceSummary } from "#invoice/list.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { BillingContext } from "#setup/context.ts";
import { currentSelections } from "#subscription/terms.ts";

interface CustomerUpdated {
  readonly name: "customer.updated";
  readonly payload: {
    readonly customerId: string;
    readonly subscriptions: readonly SubscriptionSummary[];
  };
}

interface InvoiceUpdated {
  readonly name: "invoice.updated";
  readonly payload: { readonly customerId: string; readonly invoice: InvoiceSummary };
}

/** Report each accepted change before further provider work can fail. */
export type Notify = (changes: {
  readonly changed?: string | undefined;
  readonly invoice?: InvoiceUpdated | undefined;
}) => Effect.Effect<void>;

function callback<Input>() {
  return Schema.optional(
    Schema.declare(
      (value): value is (input: Input) => void | Promise<void> => typeof value === "function",
    ),
  );
}

// @lat: [[webhook#Register handlers]]
export const handlers = Schema.Struct({
  "customer.updated": callback<{ readonly payload: CustomerUpdated["payload"] }>(),
  "invoice.updated": callback<{ readonly payload: InvoiceUpdated["payload"] }>(),
  "*": callback<{ readonly event: InvoiceUpdated | CustomerUpdated }>(),
});
export type Handlers = typeof handlers.Type;

// @lat: [[webhook#customer.updated]]
export const notifyCustomer = Effect.fnUntraced(function* (
  ctx: Pick<BillingContext, "db" | "tables"> & {
    readonly on?: Handlers | undefined;
    readonly provider: { readonly subscription: { readonly observations: Observations } };
  },
  synzaCustomerId: string,
) {
  const { db, tables, on } = ctx;
  if (!on?.["customer.updated"] && !on?.["*"]) return;
  const payload = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const owner = yield* tx.one(
        tables.synza_customer
          .where({ id: synzaCustomerId })
          .select("customerId")
          .include({ subscriptions: currentSelections(tables) }),
      );
      if (Option.isNone(owner)) return;
      const summaries = yield* subscriptionSummaries(
        owner.value.subscriptions,
        tx,
        ctx.provider.subscription.observations,
      );
      return {
        customerId: owner.value.customerId,
        subscriptions: summaries.get(synzaCustomerId) ?? [],
      };
    }),
  ).pipe(Effect.catch(() => Effect.logWarning("Customer notification read failed")));
  if (payload) yield* notify(on, { name: "customer.updated", payload });
});

// @lat: [[webhook#Handler execution]]
export const notify = Effect.fnUntraced(function* (
  on: Handlers | undefined,
  event: InvoiceUpdated | CustomerUpdated,
) {
  if (!on) return;
  const wildcard = on["*"];
  // Dates remain mutable even in a readonly payload.
  if (on[event.name]) {
    const named = wildcard ? structuredClone(event) : event;
    yield* invoke(named.name, () =>
      named.name === "invoice.updated"
        ? on["invoice.updated"]?.({ payload: named.payload })
        : on["customer.updated"]?.({ payload: named.payload }),
    );
  }
  if (wildcard) yield* invoke("*", () => wildcard({ event }));
});

function invoke(handler: string, run: () => void | Promise<void>) {
  return Effect.tryPromise(async () => run()).pipe(
    Effect.catch(() => Effect.logWarning("Host handler failed", { handler })),
  );
}
