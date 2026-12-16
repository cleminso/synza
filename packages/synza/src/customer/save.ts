/* Accept a Customer profile and Free defaults before optional synchronization. */
import { Data, DateTime, Effect, Equal, Option, Record, Result, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { decodePlansEffect } from "#catalog/declarations.ts";
import type { Plan } from "#catalog/declarations.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { AcceptanceUnknown } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaCustomer,
  SynzaSubscription,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";
import { activateFree } from "#subscription/activation.ts";
import { vacantDefaults } from "#subscription/occupancy.ts";

import { customerId, customerInput, metadata } from "./input.ts";

// @lat: [[customer#Synchronize with Stripe]]
export const upsertCustomer = Effect.fnUntraced(function* <E>(
  db: JazzDb,
  tables: SaveTables,
  plans: readonly Plan[],
  currency: Currency,
  input: unknown,
  sync: (customer: SynzaCustomer) => Effect.Effect<unknown, E>,
) {
  const { upsertProviderCustomer, ...profile } = yield* decodeUpsert(input);
  const accepted = yield* acceptCustomer(db, tables, plans, currency, profile);
  if (upsertProviderCustomer) yield* sync(accepted.customer);
  return accepted;
});

// @lat: [[customer#Create or update a Customer]]
export const saveCustomer = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: SaveTables,
  plans: readonly Plan[],
  currency: Currency,
  input: unknown,
) {
  const profile = yield* decodeProfile(input);
  return yield* acceptCustomer(db, tables, plans, currency, profile);
});

// @lat: [[customerLifecycle#Save acceptance]]
const acceptCustomer = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: SaveTables,
  declarations: readonly Plan[],
  currency: Currency,
  profile: typeof Profile.Type,
) {
  const plans = yield* decodePlansEffect(declarations);
  let bound = Option.none<string>();
  let attempted = Option.none<SaveAttempt>();
  const result = yield* Effect.result(
    billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        attempted = Option.none();
        const current = yield* tx.one(tables.synza_customer.where({ customerId: profile.id }));
        if (Option.isSome(bound) && (Option.isNone(current) || current.value.id !== bound.value)) {
          return yield* new CustomerConflict({ customerId: profile.id });
        }
        // A staged insert is not an existing identity. A competing creation can win.
        bound = Option.map(current, (row) => row.id);
        const offers = yield* vacantDefaults(tx, tables, bound, plans, currency);
        const now = yield* DateTime.nowAsDate;
        const customer = yield* saveProfile(tx, tables, profile, current, now);
        const activation = { _tag: "Start", customerId: customer.id } as const;
        const defaults = yield* Effect.forEach(offers, (offer) =>
          activateFree(tx, tables, activation, offer.planVersionId, now),
        );
        const accepted = { customer, defaults };
        attempted = Option.some(accepted);
        return accepted;
      }),
    ),
  );
  if (Result.isSuccess(result)) return result.success;
  const cause = result.failure;
  if (cause._tag !== "AcceptanceUnknown" || Option.isNone(attempted)) {
    return yield* cause;
  }
  const attempt = attempted.value;
  const confirmation = yield* Effect.result(
    billingTransaction(db, (tx) => confirmSave(tx, tables, attempt)),
  );
  if (Result.isSuccess(confirmation) && confirmation.success) return attempt;
  return yield* new UncertainSave({ customerId: profile.id, cause });
});

// @lat: [[customer#Create or update a Customer]]
const saveProfile = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SaveTables,
  input: typeof Profile.Type,
  current: Option.Option<SynzaCustomer>,
  now: Date,
) {
  const previous = Option.getOrUndefined(current);
  const fields = {
    name: (input.name ?? previous?.name) || null,
    email: (input.email ?? previous?.email) || null,
    metadata:
      input.metadata === undefined
        ? (previous?.metadata ?? null)
        : Record.isEmptyReadonlyRecord(input.metadata)
          ? null
          : input.metadata,
  };
  if (previous) {
    const updated = { ...previous, ...fields };
    if (!Equal.equals(previous, updated))
      yield* tx.update(tables.synza_customer, previous.id, fields);
    return updated;
  }
  const customer = yield* tx.insert(tables.synza_customer, { customerId: input.id, ...fields });
  yield* tx.insert(tables.synza_activity_log, {
    kind: "customer.created",
    customerId: customer.id,
    recordedAt: now,
    details: {},
  });
  return customer;
});

// @lat: [[storage#Operation acceptance owners]]
const confirmSave = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SaveTables,
  { customer, defaults }: SaveAttempt,
) {
  const current = yield* tx.one(tables.synza_customer.where({ customerId: customer.customerId }));
  if (!Option.contains(current, customer)) return false;
  if (!defaults.length) return true;
  const assignments = yield* tx.all(tables.synza_subscription.where({ customerId: customer.id }));
  return defaults.every((expected) =>
    assignments.some(
      (row) =>
        row.id === expected.id &&
        row.planVersionId === expected.planVersionId &&
        row.activatedAt !== null,
    ),
  );
});

const Profile = Schema.Struct({
  ...customerId.fields,
  name: Schema.optional(Schema.String),
  email: Schema.optional(Schema.String),
  metadata: Schema.optional(metadata),
  upsertProviderCustomer: Schema.optional(Schema.Literal(false)),
});
const decodeProfile = customerInput(Profile);
const decodeUpsert = customerInput(
  Schema.Struct({
    ...Profile.fields,
    upsertProviderCustomer: Schema.optional(Schema.Boolean),
  }),
);

class CustomerConflict extends Data.TaggedError("CustomerConflict")<{ customerId: string }> {}
class UncertainSave extends Data.TaggedError("UncertainSave")<{
  customerId: string;
  cause: AcceptanceUnknown;
}> {}

type SaveTables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_activity_log"
  | "synza_subscription"
  | "synza_entitlement"
  | "synza_plan_version"
  | "synza_plan_feature"
>;

interface SaveAttempt {
  readonly customer: SynzaCustomer;
  readonly defaults: readonly SynzaSubscription[];
}
