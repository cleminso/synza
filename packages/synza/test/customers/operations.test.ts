import { Effect } from "effect";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import { describe, expect, it } from "vitest";

import { ensureFreeDefaults } from "../../src/customers/defaults.ts";
import { notifySubscriptionChange } from "../../src/customers/notify.ts";
import { CustomerError } from "../../src/customers/profile.ts";
import { deleteCustomer } from "../../src/customers/remove.ts";
import { upsertCustomer, upsertCustomerWithNotification } from "../../src/customers/setup.ts";
import { billingTransaction } from "../../src/jazz/billingTransaction.ts";
import { customerStore, localProvider } from "./fixtures.ts";

describe("Customer operations", () => {
  // @lat: [[storage#Customer setup acceptance]]
  it("reconciles accepted setup after lost confirmation before synchronizing the provider", async () => {
    const { jazz, db, tables } = await customerStore();
    try {
      const uncertain: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction(body).pipe(
            Effect.flatMap(() =>
              Effect.fail(
                new JazzError({
                  operation: "serializableTransaction",
                  cause: new Error("Lost confirmation"),
                }),
              ),
            ),
          ),
      };
      let synchronized: string | undefined;
      const profile = await Effect.runPromise(
        upsertCustomer(
          uncertain,
          tables,
          { id: "customer", email: "email@example.test", upsertProviderCustomer: true },
          {
            ...localProvider,
            synchronize: (_db, rowId) =>
              Effect.sync(() => {
                synchronized = rowId;
              }),
          },
        ),
      );
      const rows = await Effect.runPromise(db.all(tables.synza_customers));
      expect(rows).toHaveLength(1);
      expect(synchronized).toBe(rows[0]?.id);
      expect(profile).toEqual({ id: "customer", email: "email@example.test" });
    } finally {
      await jazz.close();
    }
  });

  // @lat: [[customers#Setup and profile]]
  it("preserves identity and omitted fields, replaces metadata, and clears empty text", async () => {
    const { jazz, db, tables } = await customerStore();
    try {
      await Effect.runPromise(
        upsertCustomer(
          db,
          tables,
          {
            id: " customer ",
            email: "first@example.test",
            name: "First",
            metadata: { old: "value" },
          },
          localProvider,
        ),
      );
      const [before] = await Effect.runPromise(db.all(tables.synza_customers));
      const result = await Effect.runPromise(
        upsertCustomer(
          db,
          tables,
          {
            id: " customer ",
            name: "",
            metadata: {},
          },
          localProvider,
        ),
      );
      const [after] = await Effect.runPromise(db.all(tables.synza_customers));
      expect(after?.id).toBe(before?.id);
      expect(result).toEqual({ id: " customer ", email: "first@example.test", metadata: {} });
      expect(after?.name).toBeNull();
      expect(after?.metadata).toEqual({});
      const failure = await Effect.runPromise(
        upsertCustomer(
          db,
          tables,
          {
            id: " customer ",
            email: null as unknown as string,
          },
          localProvider,
        ).pipe(Effect.flip),
      );
      expect(failure).toBeInstanceOf(CustomerError);
      expect(failure.code).toBe("INVALID_INPUT");
      expect((await Effect.runPromise(db.all(tables.synza_customers)))[0]).toEqual(after);
    } finally {
      await jazz.close();
    }
  });

  // @lat: [[storage#Customer setup acceptance]]
  it("accepts defaults atomically and does not reset their identity on reentry", async () => {
    const { jazz, db, tables } = await customerStore();
    try {
      const plan = await Effect.runPromise(
        billingTransaction(db, (tx) =>
          tx.insert(tables.synza_products, {
            planId: "free",
            version: 1n,
            groupId: "main",
            isDefault: true,
            publishedAt: new Date(),
          }),
        ),
      );
      const notifications: string[] = [];
      const run = () =>
        upsertCustomerWithNotification(db, tables, { id: "customer" }, localProvider, (id) =>
          Effect.sync(() => {
            notifications.push(id);
          }),
        );
      await Effect.runPromise(run());
      const assignments = await Effect.runPromise(db.all(tables.synza_subscriptions));
      expect(assignments).toHaveLength(1);
      expect(assignments[0]?.planVersionId).toBe(plan.id);
      await Effect.runPromise(run());
      expect(await Effect.runPromise(db.all(tables.synza_subscriptions))).toEqual(assignments);
      expect(notifications).toEqual(["customer"]);
      const [customer] = await Effect.runPromise(db.all(tables.synza_customers));
      const failure = new CustomerError({ code: "CONFLICT", message: "Reject enclosing work." });
      await Effect.runPromise(
        billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            const staged = yield* tx.insert(tables.synza_customers, { customerId: "rejected" });
            yield* ensureFreeDefaults(tx, tables, {
              customerRowId: staged.id,
              now: new Date(),
              occupiedPlanVersions: (tx, customerId) =>
                localProvider.occupiedPlanVersions(tx, customerId),
            });
            return yield* failure;
          }),
        ).pipe(Effect.flip),
      );
      expect(await Effect.runPromise(db.all(tables.synza_subscriptions))).toEqual(assignments);
      expect(await Effect.runPromise(db.all(tables.synza_customers))).toEqual([customer]);
    } finally {
      await jazz.close();
    }
  });

  // @lat: [[appEvents#Trigger scope]]
  it("notifies accepted defaults before a failed optional synchronization without undoing setup", async () => {
    const { jazz, db, tables } = await customerStore();
    try {
      await Effect.runPromise(
        billingTransaction(db, (tx) =>
          tx.insert(tables.synza_products, {
            planId: "free",
            version: 1n,
            groupId: "main",
            isDefault: true,
            publishedAt: new Date(),
          }),
        ),
      );
      const events: string[] = [];
      const failure = new CustomerError({
        code: "SERVICE_UNAVAILABLE",
        message: "Provider unavailable.",
      });
      const result = await Effect.runPromise(
        upsertCustomerWithNotification(
          db,
          tables,
          { id: "customer", upsertProviderCustomer: true },
          {
            ...localProvider,
            synchronize: () =>
              Effect.sync(() => {
                events.push("synchronize");
              }).pipe(Effect.flatMap(() => Effect.fail(failure))),
          },
          () =>
            Effect.sync(() => {
              events.push("notify");
            }),
        ).pipe(Effect.flip),
      );
      expect(result).toBe(failure);
      expect(events).toEqual(["notify", "synchronize"]);
      expect(await Effect.runPromise(db.all(tables.synza_customers))).toHaveLength(1);
      expect(await Effect.runPromise(db.all(tables.synza_subscriptions))).toHaveLength(1);
    } finally {
      await jazz.close();
    }
  });

  // @lat: [[customers#Removal]]
  it("retains disablement and removal identity after cleanup failure, then resumes removal", async () => {
    const { jazz, db, tables } = await customerStore();
    try {
      await Effect.runPromise(upsertCustomer(db, tables, { id: "customer" }, localProvider));
      const failure = new CustomerError({ code: "OUTCOME_UNKNOWN", message: "Cleanup unknown." });
      expect(
        await Effect.runPromise(
          deleteCustomer(
            db,
            tables,
            { id: "customer" },
            {
              ...localProvider,
              prepareRemoval: () => Effect.fail(failure),
            },
          ).pipe(Effect.flip),
        ),
      ).toBe(failure);
      const [disabled] = await Effect.runPromise(db.all(tables.synza_customers));
      expect(disabled?.removalId).toBeTypeOf("string");
      const setupFailure = await Effect.runPromise(
        upsertCustomer(db, tables, { id: "customer" }, localProvider).pipe(Effect.flip),
      );
      expect(setupFailure.code).toBe("CONFLICT");
      let resumedId: string | undefined;
      await Effect.runPromise(
        deleteCustomer(
          db,
          tables,
          { id: "customer" },
          {
            ...localProvider,
            prepareRemoval: (_db, _rowId, removalId) => {
              resumedId = removalId;
              return Effect.succeed(() => Effect.void);
            },
          },
        ),
      );
      expect(resumedId).toBe(disabled?.removalId);
      expect(await Effect.runPromise(db.all(tables.synza_customers))).toEqual([]);
      await Effect.runPromise(upsertCustomer(db, tables, { id: "customer" }, localProvider));
      expect((await Effect.runPromise(db.all(tables.synza_customers)))[0]?.id).not.toBe(
        disabled?.id,
      );
    } finally {
      await jazz.close();
    }
  });

  // @lat: [[appEvents#Dispatch and failures]]
  it("uses independent read-only enrichment and continues after named-handler failure", async () => {
    const { jazz, db, tables } = await customerStore();
    try {
      await Effect.runPromise(upsertCustomer(db, tables, { id: "customer" }, localProvider));
      const snapshots = await Effect.runPromise(db.all(tables.synza_customers));
      const payloads: unknown[] = [];
      await Effect.runPromise(
        notifySubscriptionChange(
          {
            db,
            tables,
            reads: { subscriptions: () => Effect.succeed(new Map()) },
            on: {
              "customer.updated": ({ payload }) => {
                payloads.push(payload);
                throw new Error("private");
              },
              "*": ({ event }) => {
                payloads.push(event.payload);
              },
            },
          },
          "customer",
        ),
      );
      expect(payloads).toHaveLength(2);
      expect(payloads[0]).toBe(payloads[1]);
      expect(payloads[0]).toEqual({ customerId: "customer", subscriptions: [] });
      expect(await Effect.runPromise(db.all(tables.synza_customers))).toEqual(snapshots);
    } finally {
      await jazz.close();
    }
  });
});
