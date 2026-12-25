import { expect, it } from "@effect/vitest";
import { createJazzClient } from "jazz-tools/backend";
import { memoryTestAccountStore, startTestJazz, testApp } from "jazz-tools/testing";

import { permissions as stripeRules } from "@synza/stripe/schema";
import { permissions as coreRules } from "synza/schema";

import definition from "#jazz/bindings/jazz.app.json" with { type: "json" };
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import core from "../../../synza/src/jazz/bindings/jazz.app.json" with { type: "json" };

// @lat: [[authorization#Native data access]]
it("denies direct CRUD on every generated Core and Stripe billing table", () => {
  for (const [app, rules] of [
    [core, coreRules],
    [definition, stripeRules],
  ] as const) {
    const policies: Record<string, object> = rules;
    for (const name of Object.keys(app.tables)) {
      expect({ readHistory: false, ...policies[name] }, name).toMatchObject({
        read: false,
        insert: false,
        update: false,
        delete: false,
        readHistory: false,
      });
    }
  }
});

// @lat: [[authorization#Native data access]]
it("allows host data but hides billing records and rejects native billing writes", async () => {
  const app = testApp({ tables: { ...definition.tables, notes: { columns: { text: "string" } } } });
  const rules = {
    $schema: permissions.$schema,
    tables: {
      ...permissions.tables,
      notes: {
        read: "true",
        insert: "true",
        update: "true",
        delete: "true",
      },
    },
  };
  const server = await startTestJazz({ app, permissions: rules });
  try {
    const { db } = await server.jazz.createClient();
    const customers = app.synza_customer;
    const links = app.synza_stripe_customer;
    const global = { tier: "global" } as const;
    const customer = await db
      .insert(customers, { customerId: "org", name: "Original" })
      .wait(global);
    const removed = await db.insert(customers, { customerId: "deleted" }).wait(global);
    const link = await db
      .insert(links, { synzaCustomerId: customer.id, stripeCustomerId: "cus_org" })
      .wait(global);
    const note = await db.insert(app.notes, { text: "public" }).wait(global);
    const history = app.$history.synza_customer.where({ id: customer.id });
    const [version] = await db.all(app.$history.notes.where({ id: note.id }));
    await db.update(customers, customer.id, { name: "Current" }).wait(global);
    await db.delete(customers, removed.id).wait(global);
    const current = await db.all(customers);
    expect(current).toMatchObject([{ id: customer.id, name: "Current" }]);
    expect(await db.all(customers.includeDeleted())).toHaveLength(2);
    expect(await db.all(history)).toContainEqual(expect.objectContaining({ name: "Original" }));
    expect((await db.allAsOf(customers, version.$acceptedAt)).rows).toEqual(
      expect.arrayContaining([customer, removed]),
    );

    const client = await createJazzClient({
      app,
      permissions: rules,
      serverUrl: server.url,
      initial: "device",
      store: memoryTestAccountStore(),
      driver: { type: "memory" },
    });
    try {
      const user = client.db;
      const remote = { tier: "remote" } as const;
      expect(await user.all(app.notes, remote)).toEqual([note]);
      expect((await user.allAsOf(app.notes, version.$acceptedAt)).rows).toEqual([note]);
      await user.update(app.notes, note.id, { text: "edited" }).wait(global);
      expect(await db.all(app.notes)).toMatchObject([{ text: "edited" }]);
      expect(await user.all(customers, remote)).toEqual([]);
      expect(await user.all(links, remote)).toEqual([]);
      expect(await user.all(customers.includeDeleted(), remote)).toEqual([]);
      expect(await user.all(history, remote)).toEqual([]);
      expect((await user.allAsOf(customers, version.$acceptedAt)).rows).toEqual([]);
      const denied = { code: "permission_denied" };
      await expect(
        user.insert(customers, { customerId: "other" }).wait(global),
      ).rejects.toMatchObject(denied);
      await expect(
        user.update(customers, customer.id, { name: "Changed" }).wait(global),
      ).rejects.toMatchObject(denied);
      await expect(user.delete(links, link.id).wait(global)).rejects.toMatchObject(denied);
      expect(await db.all(customers)).toEqual(current);
      expect(await db.all(links)).toEqual([link]);
    } finally {
      await client.close();
    }
  } finally {
    await server.stop();
  }
});
