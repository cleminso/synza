/* Accept a Customer profile and Free defaults before optional synchronization. */
import { Data, DateTime, Effect, Equal, Option, Record, Result, Schema } from "effect";
import type { JazzDb, JazzError, JazzTransaction } from "jazz-tools/effect";

import type { Plan } from "#catalog/declarations.ts";
import { selectFreeDefaults } from "#catalog/selection.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaCustomer,
  SynzaSubscription,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";
import { activateFree } from "#subscription/activation.ts";

import { customerId, customerInput, metadata } from "./input.ts";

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
class CustomerConflict extends Data.TaggedError("CONFLICT")<{ customerId: string }> {}
class MissingAssignmentTerms extends Data.TaggedError("MissingAssignmentTerms")<{
  planVersionId: string;
}> {}
class UncertainSave extends Data.TaggedError("OUTCOME_UNKNOWN")<{
  customerId: string;
  cause: JazzError;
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
  return yield* acceptCustomer(db, tables, plans, currency, yield* decodeProfile(input));
});

// @lat: [[subscription#New subscriptions#Plan selection]]
const vacantDefaults = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SaveTables,
  current: Option.Option<SynzaCustomer>,
  declarations: readonly Plan[],
  currency: Currency,
) {
  const offers = yield* selectFreeDefaults(tx, tables, declarations, currency);
  if (!offers.length || Option.isNone(current)) return offers;
  const rows = yield* tx.all(
    tables.synza_subscription
      .where({ customerId: current.value.id })
      .include({ planVersion: true }),
  );
  const plans = new Set<string>();
  const groups = new Set<string>();
  for (const row of rows) {
    if (row.phase === "closed" || row.endedAt !== null) continue;
    if (!row.planVersion)
      return yield* new MissingAssignmentTerms({ planVersionId: row.planVersionId });
    plans.add(row.planVersion.planId);
    if (row.planVersion.groupId !== null) groups.add(row.planVersion.groupId);
  }
  return offers.filter(
    ({ plan }) => !plans.has(plan.id) && !(plan.group && groups.has(plan.group)),
  );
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

interface SaveAttempt {
  readonly customer: SynzaCustomer;
  readonly defaults: readonly SynzaSubscription[];
}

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

// @lat: [[customerLifecycle#Save acceptance]]
const acceptCustomer = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: SaveTables,
  declarations: readonly Plan[],
  currency: Currency,
  profile: typeof Profile.Type,
) {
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
        const offers = yield* vacantDefaults(tx, tables, current, declarations, currency);
        const now = yield* DateTime.nowAsDate;
        const customer = yield* saveProfile(tx, tables, profile, current, now);
        const defaults = yield* Effect.forEach(offers, (offer) =>
          activateFree(tx, tables, customer.id, offer.planVersionId, now),
        );
        const accepted = { customer, defaults };
        attempted = Option.some(accepted);
        return accepted;
      }),
    ),
  );
  if (Result.isSuccess(result)) return result.success;
  const cause = result.failure;
  if (
    cause._tag !== "JazzError" ||
    cause.operation !== "serializableTransaction" ||
    Option.isNone(attempted)
  ) {
    return yield* cause;
  }
  const attempt = attempted.value;
  const confirmation = yield* Effect.result(
    billingTransaction(db, (tx) => confirmSave(tx, tables, attempt)),
  );
  if (Result.isSuccess(confirmation) && confirmation.success) return attempt;
  return yield* new UncertainSave({ customerId: profile.id, cause });
});
