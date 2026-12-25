/* Accept Customer profiles and coordinate provider synchronization and deletion. */
import { Data, DateTime, Effect, Equal, Option, Record, Redacted, Result, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { notify, notifyCustomer, occurrenceIdentity } from "#api/notifications.ts";
import type { Handlers } from "#api/notifications.ts";
import { defineOperation } from "#api/operation.ts";
import { AcceptanceUnknown, billingTransaction } from "#jazz/billingTransaction.ts";
import type { app, SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";
import type { CustomerAssociation, CustomerDeletion, CustomerProvider } from "#setup/provider.ts";

import { activateDefaults } from "./defaults.ts";
import { customerInput, decodeCustomerId, profile } from "./input.ts";
import type { CustomerIdInput } from "./input.ts";
import { MissingCustomer, publicCustomer, readCustomerProfile } from "./read.ts";
import type { Customer } from "./read.ts";
import type { Observations } from "./subscriptions.ts";

const Upsert = Schema.Struct({
  ...profile.fields,
  upsertProviderCustomer: Schema.optional(Schema.Boolean),
});

export type CustomerInput = typeof Upsert.Type;
export const decodeUpsert = customerInput(Upsert);

type CustomerSetup = Pick<BillingContext, "db" | "tables" | "catalog"> & {
  readonly on?: Handlers | undefined;
  readonly provider: { readonly subscription: { readonly observations: Observations } };
};

// @lat: [[customer#Create or update a Customer]]
export const upsertCustomer = defineOperation(decodeUpsert)(
  Effect.fn("upsertCustomer")(function* <E extends { readonly _tag: string }>(
    ctx: CustomerSetup & {
      readonly provider: { readonly customer: Pick<CustomerProvider<E>, "sync"> };
    },
    { upsertProviderCustomer, ...profile }: CustomerInput,
  ) {
    const customer = yield* acceptCustomer(ctx, profile, "upsert");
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
      on,
      provider: { customer: provider },
    }: Pick<BillingContext, "db" | "tables"> & {
      readonly on?: Handlers | undefined;
      readonly provider: {
        readonly customer: Pick<CustomerDeletion<Read>, "readAssociation"> &
          Pick<CustomerDeletion<Remote>, "deleteRemote"> &
          Pick<CustomerDeletion<Local>, "removeRecords">;
      };
    },
    { id: customerId }: CustomerIdInput,
  ) {
    const target = tables.synza_customer.where({ customerId }).select("id", "customerId");
    let bound: DeleteTarget | undefined;
    let attemptedSynzaCustomerId: string | undefined;
    const deletion = Effect.gen(function* () {
      const first = yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          attemptedSynzaCustomerId = undefined;
          const customer = yield* tx.one(target);
          if (Option.isNone(customer)) return yield* new MissingCustomer({ customerId });
          const synzaCustomerId = customer.value.id;
          if (bound && synzaCustomerId !== bound.customer.id) return yield* new ChangedCustomer();
          const association = yield* provider.readAssociation(tx, synzaCustomerId);
          if (bound && !Equal.equals(bound.association, association))
            return yield* new ChangedCustomer();
          bound = { customer: customer.value, association };
          if (Option.isSome(association))
            return { link: bound, providerCustomerId: association.value.providerCustomerId };
          const payload = yield* removeLocal(tx, tables, bound, provider);
          attemptedSynzaCustomerId = synzaCustomerId;
          return { payload };
        }),
      );
      if (first.payload) return first.payload;
      const { link, providerCustomerId } = first;
      const synzaCustomerId = link.customer.id;
      yield* provider.deleteRemote(providerCustomerId);
      return yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          attemptedSynzaCustomerId = undefined;
          const customer = yield* tx.one(target);
          if (Option.isNone(customer) || customer.value.id !== synzaCustomerId)
            return yield* new ChangedCustomer();
          const payload = yield* removeLocal(tx, tables, link, provider);
          attemptedSynzaCustomerId = synzaCustomerId;
          return payload;
        }),
      );
    });
    const result = yield* Effect.result(deletion);
    // @lat: [[webhook#Handler execution]]
    if (Result.isSuccess(result)) {
      yield* notify(on, { name: "customer.deleted", payload: result.success });
    } else {
      const cause = result.failure;
      const synzaCustomerId = attemptedSynzaCustomerId;
      if (!(cause instanceof AcceptanceUnknown) || !synzaCustomerId)
        return yield* Effect.fail(cause);
      const confirmation = yield* Effect.result(
        billingTransaction(db, (tx) =>
          tx.one(tables.synza_customer.where({ id: synzaCustomerId }).select("id")),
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
  ctx: CustomerSetup,
  profile: Customer,
  mode: "upsert" | "existing",
) {
  const { db, tables } = ctx;
  let found = false;
  const { customer, creation } = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const previous = Option.getOrUndefined(yield* readCustomerProfile(tx, tables, profile.id));
      if (found && !previous) return yield* new CustomerConflict({ customerId: profile.id });
      found = previous !== undefined;

      if (previous) {
        const fields = profileFields(profile, previous);
        const customer = { ...previous, ...fields };
        if (!Equal.equals(previous, customer))
          yield* tx.update(tables.synza_customer, previous.id, fields);
        return { customer };
      }
      if (mode === "existing") return yield* new MissingCustomer({ customerId: profile.id });

      const customer = yield* tx.insert(tables.synza_customer, {
        customerId: profile.id,
        ...profileFields(profile),
      });
      const recordedAt = yield* DateTime.nowAsDate;
      const activity = yield* tx.insert(tables.synza_activity_log, {
        kind: "customer.created",
        synzaCustomerId: customer.id,
        recordedAt,
        details: {},
      });
      const activations = yield* activateDefaults(ctx, tx, customer, recordedAt);
      return { customer, creation: { activity, activations } };
    }),
  ).pipe(
    Effect.catchTag("AcceptanceUnknown", (cause) =>
      Effect.fail(new UncertainSave({ customerId: profile.id, cause })),
    ),
  );
  // @lat: [[webhook#Handler execution]]
  if (creation) {
    if (creation.activations.length) yield* notifyCustomer(ctx, customer.id);
    yield* notify(ctx.on, {
      name: "customer.created",
      payload: occurrenceIdentity(creation.activity, customer),
    });
    for (const activation of creation.activations) yield* notify(ctx.on, activation);
  }
  return customer;
});

// @lat: [[customer#Create or update a Customer]]
function profileFields(input: Customer, previous?: SynzaCustomer) {
  return {
    name: (input.name ?? previous?.name) || null,
    email: (input.email ?? previous?.email) || null,
    metadata:
      input.metadata === undefined
        ? (previous?.metadata ?? null)
        : Record.isEmptyReadonlyRecord(input.metadata)
          ? null
          : input.metadata,
  };
}

// @lat: [[customer#Delete a Customer]]
const removeLocal = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: DeleteTables,
  { customer, association }: DeleteTarget,
  provider: Pick<CustomerDeletion<E>, "removeRecords">,
) {
  const owner = { synzaCustomerId: customer.id };
  const grants = yield* tx.all(tables.synza_entitlement.where(owner).select("id"));
  const selections = yield* tx.all(tables.synza_subscription.where(owner).select("id"));
  const purchases = yield* tx.all(tables.synza_purchase.where(owner).select("id"));
  yield* provider.removeRecords(
    tx,
    customer.id,
    association,
    purchases.map((row) => row.id),
  );
  for (const row of grants) yield* tx.delete(tables.synza_entitlement, row.id);
  for (const row of selections) yield* tx.delete(tables.synza_subscription, row.id);
  for (const row of purchases) yield* tx.delete(tables.synza_purchase, row.id);
  yield* tx.delete(tables.synza_customer, customer.id);
  const recordedAt = yield* DateTime.nowAsDate;
  const activity = yield* tx.insert(tables.synza_activity_log, {
    synzaCustomerId: customer.id,
    kind: "customer.deleted",
    recordedAt,
    details: {},
  });
  return occurrenceIdentity(activity, customer);
});

class CustomerConflict extends Data.TaggedError("CustomerConflict")<{ customerId: string }> {}
class UncertainSave extends Data.TaggedError("UncertainSave")<{
  customerId: string;
  cause: AcceptanceUnknown;
}> {}
class ChangedCustomer extends Data.TaggedError("ChangedCustomer") {}

interface DeleteTarget {
  readonly customer: Pick<SynzaCustomer, "id" | "customerId">;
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
