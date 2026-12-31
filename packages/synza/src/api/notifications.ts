/* Await optional host callbacks outside billing acceptance and retries. */
import { Effect, Option, Schema } from "effect";

import type { BillingInterval } from "#catalog/prices.ts";
import { subscriptionSummaries } from "#customer/subscriptions.ts";
import type { Observations, SubscriptionSummary } from "#customer/subscriptions.ts";
import type { InvoiceSummary } from "#invoice/list.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { SynzaActivityLog, SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";
import type { Eligibility } from "#subscription/contracts.ts";
import { currentSelections } from "#subscription/terms.ts";
import type { assignmentTerms, selectionTerms } from "#subscription/terms.ts";

// @lat: [[webhook#Commercial occurrences]]
export function occurrenceIdentity(
  activity: Pick<SynzaActivityLog, "id" | "recordedAt">,
  customer: Pick<SynzaCustomer, "id" | "customerId">,
) {
  return {
    occurrenceId: activity.id,
    customerId: customer.customerId,
    synzaCustomerId: customer.id,
    recordedAt: activity.recordedAt,
  } as const;
}

type Identity = ReturnType<typeof occurrenceIdentity>;
type Assignment = ReturnType<typeof assignmentTerms>;
type Assigned = Identity & { readonly assignment: Assignment };

function callback<Input>() {
  return Schema.optional(
    Schema.declare(
      (value): value is (input: Input) => void | Promise<void> => typeof value === "function",
    ),
  );
}

// @lat: [[webhook#Register handlers]]
function named<Payload>() {
  return callback<{ readonly payload: Payload }>();
}

const events = {
  "customer.created": named<Identity>(),
  "customer.deleted": named<Identity>(),
  "customer.updated": named<{
    readonly customerId: string;
    readonly subscriptions: readonly SubscriptionSummary[];
  }>(),
  "invoice.updated": named<{ readonly customerId: string; readonly invoice: InvoiceSummary }>(),
  "purchase.accepted": named<
    Identity & {
      readonly purchaseId: string;
      readonly planId: string;
      readonly planVersionId: string;
      readonly quantity: bigint;
      readonly acceptedAt: Date;
    }
  >(),
  "subscription.activated": named<Assigned & { readonly activatedAt: Date }>(),
  "subscription.replaced": named<
    Identity & {
      readonly source: Assignment;
      readonly target: Assignment;
      readonly activatedAt: Date;
    }
  >(),
  "subscription.change_scheduled": named<
    Identity & {
      readonly source: Assignment;
      readonly target: Assignment;
      readonly scheduledFor: Date;
    }
  >(),
  "subscription.end_scheduled": named<Assigned & { readonly endsAt: Date }>(),
  "subscription.intent_cleared": named<
    Assigned & {
      readonly endsAt: Date | null;
      readonly target: ReturnType<typeof selectionTerms> | null;
      readonly scheduledFor: Date | null;
    }
  >(),
  "subscription.cycle_changed": named<
    Assigned & {
      readonly previousInterval: BillingInterval;
      readonly previousIntervalCount: number;
    }
  >(),
  "subscription.eligibility_changed": named<
    Assigned & {
      readonly previousEligibility: Eligibility;
      readonly eligibility: Eligibility;
    }
  >(),
  "subscription.ended": named<
    Assigned & { readonly endedAt: Date; readonly reason: "terminated" }
  >(),
};

type Payloads = {
  [K in keyof typeof events]: Parameters<NonNullable<(typeof events)[K]["Type"]>>[0]["payload"];
};
type EventOf<K extends keyof Payloads> = {
  [P in K]: { readonly name: P; readonly payload: Payloads[P] };
}[K];
export type BillingEvent = EventOf<keyof Payloads>;
export type SubscriptionOccurrence = EventOf<Extract<keyof Payloads, `subscription.${string}`>>;

export const handlers = Schema.Struct({
  ...events,
  "*": callback<{ readonly event: BillingEvent }>(),
});
export type Handlers = typeof handlers.Type;

/** Report confirmed work before further provider work can fail. */
export type Notify = (changes: {
  readonly occurrences?: readonly SubscriptionOccurrence[] | undefined;
  readonly invoice?: EventOf<"invoice.updated"> | undefined;
  readonly purchase?: EventOf<"purchase.accepted"> | undefined;
}) => Effect.Effect<void>;

// @lat: [[webhook#Handler execution]]
export const notifyAccepted = Effect.fnUntraced(function* (
  ctx: Parameters<typeof notifyCustomer>[0],
  { occurrences, invoice, purchase }: Parameters<Notify>[0],
) {
  if (!ctx.on) return;
  const first = occurrences?.[0] ?? purchase;
  if (first) yield* notifyCustomer(ctx, first.payload.synzaCustomerId);
  if (invoice) yield* notify(ctx.on, invoice);
  if (purchase) yield* notify(ctx.on, purchase);
  if (occurrences) for (const event of occurrences) yield* notify(ctx.on, event);
});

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
export const notify = Effect.fnUntraced(function* (on: Handlers | undefined, event: BillingEvent) {
  if (!on) return;
  const wildcard = on["*"];
  // Dates can be shared across occurrences and remain mutable in readonly payloads.
  if (on[event.name]) yield* invoke(event.name, () => callNamed(on, event));
  if (wildcard) yield* invoke("*", () => wildcard({ event: structuredClone(event) }));
});

function callNamed<K extends keyof Payloads>(
  on: {
    [P in keyof Payloads]?:
      | ((input: { readonly payload: Payloads[P] }) => void | Promise<void>)
      | undefined;
  },
  event: EventOf<K>,
) {
  return on[event.name]?.({ payload: structuredClone(event.payload) });
}

function invoke(handler: string, run: () => void | Promise<void>) {
  return Effect.tryPromise(async () => run()).pipe(
    Effect.catch(() => Effect.logWarning("Host handler failed", { handler })),
  );
}
