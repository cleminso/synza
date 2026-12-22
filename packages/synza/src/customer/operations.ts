/* Accept Customer profiles and coordinate provider synchronization and deletion. */
import { Data, DateTime, Effect, Equal, Option, Record, Redacted, Result, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { notifyCustomer } from "#api/notifications.ts";
import type { Handlers } from "#api/notifications.ts";
import { defineOperation } from "#api/operation.ts";
import type { FreeOffer } from "#catalog/offers.ts";
import type { Catalog } from "#catalog/versions.ts";
import { AcceptanceUnknown, billingTransaction } from "#jazz/billingTransaction.ts";
import type { app, SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";
import type { CustomerAssociation, CustomerDeletion, CustomerProvider } from "#setup/provider.ts";
import { activateDefaults } from "#subscription/activation.ts";
import type { Observations } from "#subscription/read.ts";

import { customerInput, decodeCustomerId, profile } from "./input.ts";
import type { CustomerIdInput } from "./input.ts";
import { MissingCustomer, publicCustomer } from "./read.ts";
import type { Customer } from "./read.ts";

const Upsert = Schema.Struct({
  ...profile.fields,
  upsertProviderCustomer: Schema.optional(Schema.Boolean),
});

export type CustomerInput = typeof Upsert.Type;
export const decodeUpsert = customerInput(Upsert);

// @lat: [[customer#Create or update a Customer]]
export const upsertCustomer = defineOperation(decodeUpsert)(
  Effect.fn("upsertCustomer")(function* <E extends { readonly _tag: string }>(
    ctx: Pick<BillingContext, "db" | "tables" | "catalog"> & {
      readonly on?: Handlers | undefined;
      readonly provider: {
        readonly customer: Pick<CustomerProvider<E>, "sync">;
        readonly subscription: { readonly observations: Observations };
      };
    },
    { upsertProviderCustomer, ...profile }: CustomerInput,
  ) {
    const { customer, activated } = yield* acceptCustomer(ctx.db, ctx.tables, profile, ctx.catalog);
    if (activated) yield* notifyCustomer(ctx, customer.id);
    if (upsertProviderCustomer) yield* ctx.provider.customer.sync(customer);
    return yield* publicCustomer(customer);
  }),
);

// @lat: [[customerLifecycle#Delete acceptance]]
export const deleteCustomer = defineOperation(decodeCustomerId)(
  Effect.fnUntraced(function* <Read, Remote, Local>(
    {
      db,
      tables,
      provider: { customer: provider },
    }: Pick<BillingContext, "db" | "tables"> & {
      readonly provider: {
        readonly customer: Pick<CustomerDeletion<Read>, "readAssociation"> &
          Pick<CustomerDeletion<Remote>, "deleteRemote"> &
          Pick<CustomerDeletion<Local>, "removeRecords">;
      };
    },
    { id }: CustomerIdInput,
  ) {
    const target = tables.synza_customer.where({ customerId: id }).select("id");
    let bound: DeleteTarget | undefined;
    let attemptedId: string | undefined;
    const deletion = Effect.gen(function* () {
      const link = yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          attemptedId = undefined;
          const customer = yield* tx.one(target);
          if (Option.isNone(customer)) return yield* new MissingCustomer({ customerId: id });
          const customerId = customer.value.id;
          if (bound && customerId !== bound.customerId) return yield* new ChangedCustomer();
          const association = yield* provider.readAssociation(tx, customerId);
          if (bound && !Equal.equals(bound.association, association))
            return yield* new ChangedCustomer();
          bound = { customerId, association };
          if (Option.isNone(association)) {
            yield* removeLocal(tx, tables, bound, provider);
            attemptedId = customerId;
          }
          return bound;
        }),
      );
      const { customerId, association } = link;
      if (Option.isNone(association)) return;
      yield* provider.deleteRemote(association.value.providerId);
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          attemptedId = undefined;
          const customer = yield* tx.one(target);
          if (Option.isNone(customer) || customer.value.id !== customerId)
            return yield* new ChangedCustomer();
          yield* removeLocal(tx, tables, link, provider);
          attemptedId = customerId;
        }),
      );
    });
    const result = yield* Effect.result(deletion);
    if (Result.isFailure(result)) {
      const cause = result.failure;
      const customerId = attemptedId;
      if (!(cause instanceof AcceptanceUnknown) || !customerId) return yield* Effect.fail(cause);
      const confirmation = yield* Effect.result(
        billingTransaction(db, (tx) =>
          tx.one(tables.synza_customer.where({ id: customerId }).select("id")),
        ),
      );
      if (Result.isFailure(confirmation))
        return yield* new AcceptanceUnknown({
          cause: cause.cause,
          confirmationFailure: Redacted.make(confirmation.failure),
        });
      if (Option.isSome(confirmation.success)) return yield* cause;
    }
    return { success: true } as const;
  }),
);

// @lat: [[customerLifecycle#Save acceptance]]
export const acceptCustomer = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: typeof app,
  profile: Customer,
  catalog: Catalog,
) {
  const target = tables.synza_customer.where({ customerId: profile.id });
  let boundId: string | undefined;
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const current = yield* tx.one(target);
      const previous = Option.getOrUndefined(current);
      if (boundId !== undefined && previous?.id !== boundId) {
        return yield* new CustomerConflict({ customerId: profile.id });
      }
      // A retry may adopt a concurrent creation, but not a replacement Customer.
      boundId = previous?.id;
      return yield* saveProfile(tx, tables, profile, previous, catalog);
    }),
  ).pipe(
    Effect.catchTag("AcceptanceUnknown", (cause) =>
      Effect.fail(new UncertainSave({ customerId: profile.id, cause })),
    ),
  );
});

// @lat: [[customer#Create or update a Customer]]
export const saveProfile = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  input: Customer,
  previous: SynzaCustomer | undefined,
  catalog: Catalog,
  explicit?: FreeOffer,
) {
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
    return { customer: updated, activated: false };
  }
  const customer = yield* tx.insert(tables.synza_customer, { customerId: input.id, ...fields });
  const recordedAt = yield* DateTime.nowAsDate;
  yield* tx.insert(tables.synza_activity_log, {
    kind: "customer.created",
    customerId: customer.id,
    recordedAt,
    details: {},
  });
  const defaults = yield* activateDefaults(tx, tables, catalog, customer.id, recordedAt, explicit);
  return { customer, activated: defaults.size > 0, defaults };
});

// @lat: [[customer#Delete a Customer]]
const removeLocal = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: DeleteTables,
  { customerId, association }: DeleteTarget,
  provider: Pick<CustomerDeletion<E>, "removeRecords">,
) {
  const grants = yield* tx.all(tables.synza_entitlement.where({ customerId }).select("id"));
  const selections = yield* tx.all(tables.synza_subscription.where({ customerId }).select("id"));
  const purchases = yield* tx.all(tables.synza_purchase.where({ customerId }).select("id"));
  yield* provider.removeRecords(
    tx,
    customerId,
    association,
    purchases.map((row) => row.id),
  );
  for (const row of grants) yield* tx.delete(tables.synza_entitlement, row.id);
  for (const row of selections) yield* tx.delete(tables.synza_subscription, row.id);
  for (const row of purchases) yield* tx.delete(tables.synza_purchase, row.id);
  yield* tx.delete(tables.synza_customer, customerId);
  const recordedAt = yield* DateTime.nowAsDate;
  yield* tx.insert(tables.synza_activity_log, {
    customerId,
    kind: "customer.deleted",
    recordedAt,
    details: {},
  });
});

class CustomerConflict extends Data.TaggedError("CustomerConflict")<{ customerId: string }> {}
class UncertainSave extends Data.TaggedError("UncertainSave")<{
  customerId: string;
  cause: AcceptanceUnknown;
}> {}
class ChangedCustomer extends Data.TaggedError("ChangedCustomer") {}

interface DeleteTarget {
  readonly customerId: string;
  readonly association: Option.Option<CustomerAssociation>;
}
type DeleteTables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_activity_log"
  | "synza_subscription"
  | "synza_purchase"
  | "synza_entitlement"
>;
