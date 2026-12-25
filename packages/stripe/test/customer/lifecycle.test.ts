import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Redacted, Result } from "effect";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";
import { vi } from "vitest";

import { feature, plan } from "synza/catalog";
import { AcceptanceUnknown } from "synza/provider";

import { createAndBind, customerProvider, syncCustomer } from "#customer/provider.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { toSynzaError } from "../../../synza/src/api/failure.ts";
import { notifyCustomer } from "../../../synza/src/api/notifications.ts";
import { acceptVersion, prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { deleteCustomer, upsertCustomer } from "../../../synza/src/customer/operations.ts";
import type { CustomerInput } from "../../../synza/src/customer/operations.ts";
import { getCustomer } from "../../../synza/src/customer/read.ts";
import { report } from "../../../synza/src/entitlement/usage.ts";
import { free as dailyFree } from "../../../synza/test/customer/free.ts";
import {
  customerReadContext,
  localSubscriptions,
  saveCustomer,
  seedAllocation,
} from "../../../synza/test/customer/save.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import { stripeClient } from "../customer/client.ts";

const database = memoryDatabase({ app, permissions });
const catalog = prepareCatalog([], "usd");
const profile = { id: "org", name: "Acme", upsertProviderCustomer: true };
const remote = (stripeCustomerId: string, synzaCustomerId: string | null) =>
  Response.json({
    object: "customer",
    id: stripeCustomerId,
    metadata: { synza_customer_id: synzaCustomerId },
  });

// @lat: [[customerLifecycle#Save acceptance]]
// @lat: [[webhook#Commercial occurrences]]
it.effect("competing creation keeps one activation and the winner's consumption", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const defaults = prepareCatalog([dailyFree], "usd");
    yield* acceptVersion(left, app, defaults.entries[0], defaults.currency);
    const calls: string[] = [];
    const save = (db: JazzDb, input: CustomerInput) =>
      upsertCustomer(
        {
          db,
          tables: app,
          catalog: defaults,
          on: {
            "*": ({ event }) => {
              calls.push(event.name);
            },
          },
          provider: {
            subscription: localSubscriptions,
            customer: customerProvider({
              db,
              tables: app,
              stripe: stripeClient(() => {
                throw new Error("unexpected provider call");
              }),
            }),
          },
        },
        input,
      );
    const compete = Effect.gen(function* () {
      const winner = { id: "org", email: "winner@example.org" };
      assert.deepStrictEqual(yield* save(right, winner), winner);
      yield* report(
        { db: right, tables: app, plans: [] },
        { customerId: "org", featureId: "credits", amount: 3 },
      );
    });
    const retried = yield* save(beforeFirstCommit(left, compete), { id: "org", name: "Acme" });
    assert.deepStrictEqual(retried, { id: "org", name: "Acme", email: "winner@example.org" });
    assert.deepStrictEqual(calls, [
      "customer.updated",
      "customer.created",
      "subscription.activated",
    ]);
    const assignments = yield* left.all(app.synza_subscription);
    const grants = yield* left.all(app.synza_entitlement);
    assert.lengthOf(assignments, 1);
    assert.lengthOf(grants, 1);
    const [source] = assignments;
    const owners = yield* left.all(app.synza_customer);
    assert.lengthOf(owners, 1);
    assert.deepInclude(owners[0], { id: source.synzaCustomerId, customerId: retried.id });
    assert.deepInclude(grants[0], {
      subscriptionId: source.id,
      synzaCustomerId: source.synzaCustomerId,
      balance: 7n,
      nextResetAt: new Date(86400000),
    });
    const activity = yield* left.all(
      app.synza_activity_log.where({ kind: "subscription.activated" }),
    );
    assert.lengthOf(activity, 1);
    assert.deepInclude(activity[0], {
      subscriptionId: source.id,
      synzaCustomerId: source.synzaCustomerId,
      planVersionId: source.planVersionId,
      effectiveAt: source.activatedAt,
    });
  }),
);

// @lat: [[webhook#Handler execution]]
it.effect("enriches only the original lifetime and skips a failed read", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const original = yield* saveCustomer(db, app, { id: "org" });
    const calls: unknown[] = [];
    const ctx = {
      db,
      tables: app,
      provider: { subscription: localSubscriptions },
      on: {
        "*": (input: unknown) => {
          calls.push(input);
        },
      },
    };
    const failed: JazzDb = {
      ...db,
      serializableTransaction: () =>
        Effect.fail(new JazzError({ operation: "one", cause: "unavailable" })),
    };
    yield* notifyCustomer({ ...ctx, db: failed }, original.id);
    assert.isEmpty(calls);
    yield* notifyCustomer(ctx, original.id);
    yield* db.serializableTransaction((tx) => tx.delete(app.synza_customer, original.id));
    yield* saveCustomer(db, app, { id: "org" });
    yield* notifyCustomer(ctx, original.id);
    assert.deepStrictEqual(calls, [
      { event: { name: "customer.updated", payload: { customerId: "org", subscriptions: [] } } },
    ]);
  }),
);

// @lat: [[customerLifecycle#Save acceptance]]
it.effect("does not synchronize with Stripe when Save acceptance is unknown", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const defaults = prepareCatalog([dailyFree], "usd");
    yield* acceptVersion(db, app, defaults.entries[0], defaults.currency);
    const notified = vi.fn();
    const lost: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db
          .serializableTransaction(body)
          .pipe(
            Effect.andThen(
              Effect.fail(new JazzError({ operation: "serializableTransaction", cause: "lost" })),
            ),
          ),
    };
    const request = vi.fn(() => Response.json({}));
    const customer = customerProvider({ db, tables: app, stripe: stripeClient(request) });
    const failure = yield* Effect.flip(
      upsertCustomer(
        {
          db: lost,
          tables: app,
          catalog: defaults,
          on: { "*": notified },
          provider: { customer, subscription: localSubscriptions },
        },
        profile,
      ),
    );
    assert.strictEqual(toSynzaError(failure, () => undefined).code, "OUTCOME_UNKNOWN");
    assert.strictEqual(request.mock.calls.length, 0);
    assert.strictEqual(notified.mock.calls.length, 0);
    assert.lengthOf(yield* db.all(app.synza_entitlement), 1);
  }),
);

// @lat: [[stripe#Customer synchronization]]
it.effect("keeps the local profile when Stripe metadata is reserved", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const requests: string[] = [];
    const stripe = stripeClient((method) => {
      requests.push(method);
      return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
    });
    const customer = customerProvider({ db, tables: app, stripe });
    const metadata = { synza_customer_id: "reserved" };
    const failure = yield* Effect.flip(
      upsertCustomer(
        {
          db,
          tables: app,
          catalog,
          on: undefined,
          provider: { customer, subscription: localSubscriptions },
        },
        { ...profile, metadata },
      ),
    );
    assert.strictEqual(failure._tag, "InvalidMetadata");
    assert.deepStrictEqual(yield* getCustomer(customerReadContext(db, app), profile), {
      id: profile.id,
      name: profile.name,
      metadata,
      subscriptions: [],
      entitlements: [],
    });
    assert.isEmpty(requests);
  }),
);

// @lat: [[customer#Create or update a Customer]]
it.effect("returns the accepted profile even if another Save commits during sync", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const defaults = prepareCatalog([dailyFree], "usd");
    yield* acceptVersion(db, app, defaults.entries[0], defaults.currency);
    const calls: string[] = [];
    const context = yield* Effect.context<never>();
    const stripe = stripeClient(async (_, __, body) => {
      calls.push("sync");
      await Effect.runPromiseWith(context)(saveCustomer(db, app, { id: "org", name: "Later" }));
      return remote("cus_one", body.get("metadata[synza_customer_id]"));
    });
    const customer = customerProvider({ db, tables: app, stripe });
    const saved = yield* upsertCustomer(
      {
        db,
        tables: app,
        catalog: defaults,
        on: {
          "customer.updated": () => {
            calls.push("setup");
          },
        },
        provider: { customer, subscription: localSubscriptions },
      },
      profile,
    );
    assert.deepStrictEqual(calls, ["setup", "sync"]);
    assert.deepStrictEqual(saved, { id: "org", name: "Acme" });
    assert.strictEqual((yield* getCustomer(customerReadContext(db, app), profile))?.name, "Later");
  }),
);

// @lat: [[stripe#Customer synchronization]]
it.effect("sends the accepted profile even if a local Save precedes the Stripe request", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const sent: unknown[] = [];
    const provider = stripeClient((_, path, body) => {
      sent.push([path, body.get("name"), body.get("metadata[tag]")]);
      return remote("cus_one", body.get("metadata[synza_customer_id]"));
    });
    for (const name of ["First", "Second"]) {
      const accepted = yield* saveCustomer(db, app, { id: "org", name, metadata: { tag: name } });
      yield* saveCustomer(db, app, { id: "org", name: "Local", metadata: { tag: "Local" } });
      yield* syncCustomer({ db, tables: app, stripe: provider }, accepted);
    }
    assert.deepStrictEqual(sent, [
      ["/v1/customers", "First", "First"],
      ["/v1/customers/cus_one", "Second", "Second"],
    ]);
    const [local] = yield* db.all(app.synza_customer);
    assert.deepInclude(local, { name: "Local", metadata: { tag: "Local" } });
  }),
);

// @lat: [[stripe#Customer synchronization]]
it.effect(
  "syncs only on request, preserves the accepted profile after failure and reuses the link",
  () =>
    Effect.gen(function* () {
      const db = yield* database;
      const paths: string[] = [];
      let synzaCustomerId: string | null = null;
      const provider = stripeClient((method, path, body) => {
        paths.push(`${method} ${path}`);
        if (paths.length === 1)
          return Response.json(
            { error: { message: "invalid", type: "invalid_request_error" } },
            { status: 400 },
          );
        synzaCustomerId ??= body.get("metadata[synza_customer_id]");
        return remote("cus_one", synzaCustomerId);
      });
      const save = (input: CustomerInput) =>
        upsertCustomer(
          {
            db,
            tables: app,
            catalog,
            on: undefined,
            provider: {
              customer: customerProvider({ db, tables: app, stripe: provider }),
              subscription: localSubscriptions,
            },
          },
          input,
        );
      yield* save({ id: "org" });
      const [created] = yield* db.all(app.synza_customer);
      assert.isEmpty(paths);
      yield* Effect.flip(save(profile));
      const local = yield* getCustomer(customerReadContext(db, app), { id: "org" });
      assert.strictEqual(local?.name, "Acme");
      yield* save(profile);
      yield* save(profile);
      assert.deepStrictEqual(paths, [
        "POST /v1/customers",
        "POST /v1/customers",
        "POST /v1/customers/cus_one",
      ]);
      const mappings = yield* db.all(app.synza_stripe_customer);
      assert.lengthOf(mappings, 1);
      assert.deepInclude(mappings[0], {
        synzaCustomerId: created.id,
        stripeCustomerId: "cus_one",
      });
    }),
);

// @lat: [[customerLifecycle#Verification]]
it.effect("interruption preserves the profile and prevents a late Stripe binding", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const started = yield* Deferred.make<string | null>();
    const finish = yield* Deferred.make<Response>();
    const context = yield* Effect.context<never>();
    const stripe = stripeClient((_method, _path, body) => {
      Deferred.doneUnsafe(started, Effect.succeed(body.get("metadata[synza_customer_id]")));
      return Effect.runPromiseWith(context)(Deferred.await(finish));
    });
    const create = vi.spyOn(stripe.customers, "create");
    const pending = yield* Effect.forkChild(
      upsertCustomer(
        {
          db,
          tables: app,
          catalog,
          on: undefined,
          provider: {
            customer: customerProvider({ db, tables: app, stripe }),
            subscription: localSubscriptions,
          },
        },
        profile,
      ),
    );
    const synzaCustomerId = yield* Deferred.await(started);
    yield* Fiber.interrupt(pending);
    const exit = yield* Fiber.await(pending);
    assert.isTrue(Exit.hasInterrupts(exit));
    yield* Deferred.succeed(finish, remote("cus_late", synzaCustomerId));
    const [request] = create.mock.results;
    if (request.type !== "return") return assert.fail("Expected a Stripe creation promise");
    const late = yield* Effect.promise(() => request.value);
    assert.strictEqual(late.id, "cus_late");
    if (!synzaCustomerId) return assert.fail("Missing native Customer correlation");
    const [saved] = yield* db.all(app.synza_customer);
    assert.deepInclude(saved, {
      id: synzaCustomerId,
      customerId: profile.id,
      name: profile.name,
    });
    assert.isEmpty(yield* db.all(app.synza_stripe_customer));
    yield* syncCustomer(
      { db, tables: app, stripe: stripeClient(() => remote("cus_retry", synzaCustomerId)) },
      saved,
    );
    const links = yield* db.all(app.synza_stripe_customer);
    assert.lengthOf(links, 1);
    assert.deepInclude(links[0], { synzaCustomerId, stripeCustomerId: "cus_retry" });
  }),
);

// @lat: [[customerLifecycle#Verification]]
it.effect.each(["bind", "replace"] as const)(
  "does not accept a late creation after competing %s",
  (race) =>
    Effect.gen(function* () {
      const db = yield* database;
      const original = yield* saveCustomer(db, app, { id: "org" });
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<Response>();
      const context = yield* Effect.context<never>();
      const provider = stripeClient(() => {
        Deferred.doneUnsafe(started, Effect.void);
        return Effect.runPromiseWith(context)(Deferred.await(finish));
      });
      const slow = yield* Effect.forkChild(
        Effect.result(syncCustomer({ db, tables: app, stripe: provider }, original)),
      );
      yield* Deferred.await(started);
      const fast = stripeClient(() => remote("cus_winner", original.id));
      if (race === "bind") yield* syncCustomer({ db, tables: app, stripe: fast }, original);
      else {
        yield* deleteCustomer(
          {
            db,
            tables: app,
            provider: { customer: customerProvider({ db, tables: app, stripe: fast }) },
          },
          { id: "org" },
        );
        yield* saveCustomer(db, app, { id: "org" });
      }
      yield* Deferred.succeed(finish, remote("cus_late", original.id));
      const result = yield* Fiber.join(slow);
      const links = yield* db.all(app.synza_stripe_customer);
      assert.isTrue(Result.isFailure(result));
      if (race === "bind")
        assert.deepStrictEqual(
          links.map((row) => row.stripeCustomerId),
          ["cus_winner"],
        );
      else assert.isEmpty(links);
    }),
);

// @lat: [[customerLifecycle#Provider association]]
it.effect.each(["native", "provider", "replacement"] as const)(
  "two backends refuse a stale association claim after competing %s work",
  (race) =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      const original = yield* saveCustomer(left, app, { id: "org" });
      const winner =
        race === "provider" ? yield* saveCustomer(right, app, { id: "other" }) : original;
      const client = stripeClient(() => remote("cus_winner", winner.id));
      const compete = Effect.gen(function* () {
        if (race === "replacement") {
          yield* deleteCustomer(
            {
              db: right,
              tables: app,
              provider: { customer: customerProvider({ db: right, tables: app, stripe: client }) },
            },
            { id: "org" },
          );
          yield* saveCustomer(right, app, { id: "org" });
        } else {
          yield* syncCustomer({ db: right, tables: app, stripe: client }, winner);
        }
      });
      const attempts: string[] = [];
      const slow = stripeClient((_, path) => {
        attempts.push(path);
        return remote(race === "provider" ? "cus_winner" : "cus_late", original.id);
      });
      const error = yield* Effect.flip(
        createAndBind(
          { db: beforeFirstCommit(left, compete), tables: app, stripe: slow },
          original,
        ),
      );
      assert.deepStrictEqual(attempts, ["/v1/customers"]);
      const links = yield* right.all(app.synza_stripe_customer);
      assert.deepInclude(error, {
        _tag: "CustomerMappingConflict",
        synzaCustomerId: original.id,
        ...(race === "replacement"
          ? { reason: "MissingCustomer" }
          : {
              reason: race === "native" ? "DifferentStripeCustomer" : "StripeCustomerAlreadyOwned",
              mappingId: links[0].id,
            }),
      });
      assert.deepStrictEqual(
        links.map((row) => [row.synzaCustomerId, row.stripeCustomerId]),
        race === "replacement" ? [] : [[winner.id, "cus_winner"]],
      );
      if (race === "replacement") {
        const [replacement] = yield* right.all(app.synza_customer);
        assert.notStrictEqual(replacement.id, original.id);
      }
    }),
);

// @lat: [[customerLifecycle#Delete acceptance]]
it.effect("rejects a link established after an unlinked Delete resolves its target", () =>
  Effect.gen(function* () {
    const { left: db, right } = yield* authorityClients({ app, permissions });
    const customer = yield* saveCustomer(db, app, { id: "org" });
    const calls: string[] = [];
    const provider = stripeClient((method) => {
      calls.push(method);
      return remote("cus_new", customer.id);
    });
    const competing = beforeFirstCommit(
      db,
      syncCustomer({ db: right, tables: app, stripe: provider }, customer),
    );
    const failure = yield* Effect.flip(
      deleteCustomer(
        {
          db: competing,
          tables: app,
          provider: {
            customer: customerProvider({ db: competing, tables: app, stripe: provider }),
          },
        },
        { id: "org" },
      ),
    );
    const customers = yield* db.all(app.synza_customer);
    const links = yield* db.all(app.synza_stripe_customer);
    assert.strictEqual(failure._tag, "ChangedCustomer");
    assert.deepStrictEqual(customers, [customer]);
    assert.deepStrictEqual(
      links.map((row) => row.stripeCustomerId),
      ["cus_new"],
    );
    assert.deepStrictEqual(calls, ["POST"]);
  }),
);

// @lat: [[stripe#Customer synchronization]]
it.effect(
  "does not repeat creation on lost binding response; the next sync uses the accepted link",
  () =>
    Effect.gen(function* () {
      const { left: db, right } = yield* authorityClients({ app, permissions });
      const customer = yield* saveCustomer(db, app, { id: "org" });
      const paths: string[] = [];
      const client = stripeClient((_, path) => {
        paths.push(path);
        return remote("cus_new", customer.id);
      });
      const lost: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db
            .serializableTransaction(body)
            .pipe(
              Effect.tap(() =>
                paths.length === 0
                  ? Effect.void
                  : Effect.fail(
                      new JazzError({ operation: "serializableTransaction", cause: "lost" }),
                    ),
              ),
            ),
      };
      const failure = yield* Effect.flip(
        syncCustomer({ db: lost, tables: app, stripe: client }, customer),
      );
      assert.strictEqual(failure._tag, "AcceptanceUnknown");
      assert.notInclude(JSON.stringify(failure), "lost");
      yield* syncCustomer({ db: right, tables: app, stripe: client }, customer);
      const links = yield* db.all(app.synza_stripe_customer);
      assert.deepStrictEqual(
        links.map((row) => row.stripeCustomerId),
        ["cus_new"],
      );
      assert.deepStrictEqual(paths, ["/v1/customers", "/v1/customers/cus_new"]);
    }),
);

// @lat: [[customerLifecycle#Delete acceptance]]
it.effect(
  "deletes only the bound Customer and owned records, retaining activity and receipts",
  () =>
    Effect.gen(function* () {
      const db = yield* database;
      const flag = feature({ id: "flag", kind: "boolean" });
      const free = plan({ id: "free", group: "base", default: true, includes: [flag()] });
      const pack = plan({ id: "pack", prices: [{ amount: 3 }] });
      const plans = prepareCatalog([free, pack], "usd");
      const [, purchaseVersion] = yield* Effect.forEach(plans.entries, (entry) =>
        acceptVersion(db, app, entry, plans.currency),
      );
      const requests: string[] = [];
      const provider = stripeClient((method, path, body) => {
        requests.push(`${method} ${path}`);
        return method === "POST"
          ? remote("cus_a", body.get("metadata[synza_customer_id]"))
          : Response.json({ id: "cus_a", object: "customer", deleted: true });
      });
      const seed = Effect.fnUntraced(function* (
        synzaCustomerId: string,
        mappingId: string,
        suffix: string,
      ) {
        const assignment = yield* seedAllocation(db, app, synzaCustomerId, free.id);
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            yield* tx.insert(app.synza_activity_log, {
              kind: "subscription.activated",
              synzaCustomerId,
              subscriptionId: assignment.id,
              planVersionId: assignment.planVersionId,
              recordedAt: new Date(0),
              details: {},
            });
            const purchase = yield* tx.insert(app.synza_purchase, {
              quantity: 1n,
              interaction: "interactive",
              route: "direct",
              synzaCustomerId,
              planVersionId: purchaseVersion.planVersionId,
              acceptedAt: new Date(0),
            });
            yield* tx.insert(app.synza_stripe_purchase, {
              purchaseId: purchase.id,
              stripePaymentIntentId: `pi_${suffix}`,
            });
            yield* tx.insert(app.synza_stripe_subscription, {
              stripeCustomerMappingId: mappingId,
              paymentRoute: "direct",
              stripeSubscriptionId: `sub_${suffix}`,
            });
            yield* tx.insert(app.synza_stripe_payment_method, {
              synzaCustomerId,
              stripePaymentMethodId: `pm_${suffix}`,
              observedAt: new Date(0),
              type: "card",
            });
            yield* tx.insert(app.synza_stripe_invoice, {
              synzaCustomerId,
              stripeInvoiceId: `in_${suffix}`,
              createdAt: new Date(0),
              periodStartAt: new Date(0),
              periodEndAt: new Date(1),
              currency: "usd",
              paidAmountMinorUnits: 0n,
              totalAmountMinorUnits: 0n,
              remainingAmountMinorUnits: 0n,
            });
          }),
        );
      });
      const records = Effect.all([
        db.all(app.synza_customer),
        db.all(app.synza_subscription),
        db.all(app.synza_entitlement),
        db.all(app.synza_purchase),
        db.all(app.synza_stripe_customer),
        db.all(app.synza_stripe_subscription),
        db.all(app.synza_stripe_purchase),
        db.all(app.synza_stripe_payment_method),
        db.all(app.synza_stripe_invoice),
      ]);
      const other = yield* saveCustomer(db, app, { id: "other" });
      const otherLink = yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_stripe_customer, {
          synzaCustomerId: other.id,
          stripeCustomerId: "cus_b",
        }),
      );
      yield* seed(other.id, otherLink.id, "b");
      const expected = yield* records;
      yield* upsertCustomer(
        {
          db,
          tables: app,
          catalog,
          on: undefined,
          provider: {
            customer: customerProvider({ db, tables: app, stripe: provider }),
            subscription: localSubscriptions,
          },
        },
        profile,
      );
      const [{ id: synzaCustomerId }] = yield* db.all(
        app.synza_customer.where({ customerId: "org" }),
      );
      const [mapping] = yield* db.all(app.synza_stripe_customer.where({ synzaCustomerId }));
      yield* seed(synzaCustomerId, mapping.id, "a");
      yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_stripe_webhook_event, {
          stripeEventId: "evt",
          eventType: "customer.created",
          stripeResourceId: "cus_a",
          status: "processed",
          payload: {},
          processedAt: new Date(0),
        }),
      );
      const deleted = vi.fn();
      const result = yield* deleteCustomer(
        {
          db,
          tables: app,
          on: { "customer.deleted": deleted },
          provider: { customer: customerProvider({ db, tables: app, stripe: provider }) },
        },
        { id: "org" },
      );
      assert.deepStrictEqual(result, { success: true });
      const remaining = yield* records;
      assert.deepStrictEqual(remaining, expected);
      const activity = yield* db.all(app.synza_activity_log.where({ synzaCustomerId }));
      const removal = activity.find((row) => row.kind === "customer.deleted");
      assert.isDefined(removal);
      assert.deepStrictEqual(deleted.mock.calls, [
        [
          {
            payload: {
              occurrenceId: removal.id,
              recordedAt: removal.recordedAt,
              customerId: "org",
              synzaCustomerId,
            },
          },
        ],
      ]);
      assert.sameMembers(
        activity.map((row) => row.kind),
        ["customer.created", "subscription.activated", "customer.deleted"],
      );
      const receipts = yield* db.all(app.synza_stripe_webhook_event);
      const versions = yield* db.all(app.synza_plan_version);
      assert.lengthOf(receipts, 1);
      assert.lengthOf(versions, 2);
      const absent = yield* Effect.flip(
        deleteCustomer(
          {
            db,
            tables: app,
            provider: { customer: customerProvider({ db, tables: app, stripe: provider }) },
          },
          { id: "org" },
        ),
      );
      assert.strictEqual(absent._tag, "MissingCustomer");
      assert.deepStrictEqual(requests, ["POST /v1/customers", "DELETE /v1/customers/cus_a"]);
    }),
);

// @lat: [[stripe#Customer synchronization]]
it.effect(
  "refuses an already owned Stripe identity and sends no mutation through ambiguous links",
  () =>
    Effect.gen(function* () {
      const db = yield* database;
      const owner = yield* saveCustomer(db, app, { id: "owner" });
      const other = yield* saveCustomer(db, app, { id: "other" });
      const link = (synzaCustomerId: string) =>
        db.serializableTransaction((tx) =>
          tx.insert(app.synza_stripe_customer, {
            synzaCustomerId,
            stripeCustomerId: "cus_taken",
          }),
        );
      const accepted = yield* link(owner.id);
      const requests: string[] = [];
      const provider = stripeClient((method) => {
        requests.push(method);
        return remote("cus_taken", other.id);
      });
      const ctx = { db, tables: app, stripe: provider };
      const rejected = yield* Effect.flip(syncCustomer(ctx, other));
      assert.deepInclude(rejected, {
        _tag: "CustomerMappingConflict",
        reason: "StripeCustomerAlreadyOwned",
        synzaCustomerId: other.id,
        mappingId: accepted.id,
      });
      const links = yield* db.all(app.synza_stripe_customer);
      assert.deepStrictEqual(links, [accepted]);
      yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_stripe_customer, {
          synzaCustomerId: owner.id,
          stripeCustomerId: "cus_other",
        }),
      );
      const sync = yield* Effect.flip(syncCustomer(ctx, owner));
      const deletion = yield* Effect.flip(
        deleteCustomer(
          {
            db,
            tables: app,
            provider: { customer: customerProvider({ db, tables: app, stripe: provider }) },
          },
          { id: "owner" },
        ),
      );
      assert.deepInclude(sync, {
        _tag: "CustomerMappingConflict",
        reason: "MultipleMappings",
        synzaCustomerId: owner.id,
      });
      assert.strictEqual(deletion._tag, "CustomerMappingConflict");
      assert.deepStrictEqual(requests, ["POST"]);
    }),
);

// @lat: [[customerLifecycle#Provider association]]
it.effect("refuses a blank Stripe ID without creating a provider Customer", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const org = yield* saveCustomer(db, app, { id: "org" });
    const incomplete = yield* db.serializableTransaction((tx) =>
      tx.insert(app.synza_stripe_customer, { synzaCustomerId: org.id, stripeCustomerId: " " }),
    );
    const calls: string[] = [];
    const client = stripeClient((_, path) => {
      calls.push(path);
      return remote("cus_new", org.id);
    });
    const error = yield* Effect.flip(syncCustomer({ db, tables: app, stripe: client }, org));
    assert.deepInclude(error, {
      _tag: "CustomerMappingConflict",
      reason: "BlankStripeCustomerId",
      synzaCustomerId: org.id,
      mappingId: incomplete.id,
    });
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_customer), [incomplete]);
    assert.isEmpty(calls);
  }),
);

// @lat: [[customerLifecycle#Delete acceptance]]
it.effect.each(["failure", "relink", "replacement"] as const)(
  "preserves local state across provider cleanup: %s",
  (race) =>
    Effect.gen(function* () {
      const db = yield* database;
      const original = yield* saveCustomer(db, app, { id: "org" });
      const link = yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_stripe_customer, {
          synzaCustomerId: original.id,
          stripeCustomerId: "cus_a",
        }),
      );
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<Response>();
      const context = yield* Effect.context<never>();
      const calls: string[] = [];
      const provider = stripeClient((method, path) => {
        calls.push(`${method} ${path}`);
        if (method === "GET") return Response.json({ id: "cus_a", object: "customer" });
        Deferred.doneUnsafe(started, Effect.void);
        return Effect.runPromiseWith(context)(Deferred.await(finish));
      });
      const deletion = yield* Effect.forkChild(
        Effect.flip(
          deleteCustomer(
            {
              db,
              tables: app,
              provider: { customer: customerProvider({ db, tables: app, stripe: provider }) },
            },
            { id: "org" },
          ),
        ),
      );
      yield* Deferred.await(started);
      if (race === "relink")
        yield* db.serializableTransaction((tx) =>
          tx.update(app.synza_stripe_customer, link.id, { stripeCustomerId: "cus_b" }),
        );
      if (race === "replacement") {
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            yield* tx.delete(app.synza_stripe_customer, link.id);
            yield* tx.delete(app.synza_customer, original.id);
          }),
        );
        yield* saveCustomer(db, app, { id: "org" });
      }
      const snapshot = Effect.all([
        db.all(app.synza_customer),
        db.all(app.synza_stripe_customer),
        db.all(app.synza_activity_log.orderBy("id")),
      ]);
      const expected = yield* snapshot;
      yield* Deferred.succeed(
        finish,
        race === "failure"
          ? Response.json(
              { error: { message: "refused", type: "invalid_request_error" } },
              { status: 400 },
            )
          : Response.json({ id: "cus_a", object: "customer", deleted: true }),
      );
      const error = yield* Fiber.join(deletion);
      assert.strictEqual(
        error._tag,
        race === "failure"
          ? "StripeCustomerOutcomeUnknown"
          : race === "relink"
            ? "CustomerMappingConflict"
            : "ChangedCustomer",
      );
      const after = yield* snapshot;
      assert.deepStrictEqual(after, expected);
      assert.deepStrictEqual(
        calls,
        race === "failure"
          ? ["DELETE /v1/customers/cus_a", "GET /v1/customers/cus_a"]
          : ["DELETE /v1/customers/cus_a"],
      );
    }),
);

// @lat: [[customerLifecycle#Delete acceptance]]
it.effect.each(["original remains", "confirmation fails"] as const)(
  "keeps Delete uncertain when %s",
  (scenario) =>
    Effect.gen(function* () {
      const db = yield* database;
      const original = yield* saveCustomer(db, app, { id: "org" });
      let attempted = false;
      const confirmation = new JazzError({ operation: "one", cause: "private read failure" });
      const fault: JazzDb = {
        ...db,
        serializableTransaction: (body) => {
          if (attempted)
            return scenario === "original remains"
              ? db.serializableTransaction(body)
              : Effect.fail(confirmation);
          return db.serializableTransaction((tx) =>
            Effect.gen(function* () {
              yield* body(tx);
              attempted = true;
              return yield* new JazzError({ operation: "serializableTransaction", cause: "lost" });
            }),
          );
        },
      };
      const stripe = stripeClient(() => assert.fail("No provider work for an unlinked Customer"));
      const failure = yield* Effect.flip(
        deleteCustomer(
          {
            db: fault,
            tables: app,
            provider: { customer: customerProvider({ db: fault, tables: app, stripe }) },
          },
          { id: "org" },
        ),
      );
      assert.instanceOf(failure, AcceptanceUnknown);
      assert.strictEqual(Redacted.value(failure.cause).cause, "lost");
      if (scenario === "confirmation fails") {
        assert.isDefined(failure.confirmationFailure);
        assert.strictEqual(Redacted.value(failure.confirmationFailure), confirmation);
      } else {
        assert.isUndefined(failure.confirmationFailure);
      }
      assert.notInclude(JSON.stringify(failure), "private");
      assert.deepStrictEqual(yield* db.all(app.synza_customer), [original]);
      assert.isEmpty(yield* db.all(app.synza_activity_log.where({ kind: "customer.deleted" })));
    }),
);

// @lat: [[customerLifecycle#Delete acceptance]]
// @lat: [[webhook#Handler execution]]
it.effect.each(["rollback", "response loss", "unlinked response loss"] as const)(
  "checks final local deletion: %s",
  (scenario) =>
    Effect.gen(function* () {
      const db = yield* database;
      const defaults = prepareCatalog([dailyFree], "usd");
      yield* acceptVersion(db, app, defaults.entries[0], defaults.currency);
      const original = yield* saveCustomer(db, app, { id: "org" }, defaults);
      const [grant] = yield* db.all(app.synza_entitlement);
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_entitlement, grant.id, { balance: 3n }),
      );
      const assignments = yield* db.all(app.synza_subscription);
      const unlinked = scenario === "unlinked response loss";
      const link = unlinked
        ? undefined
        : yield* db.serializableTransaction((tx) =>
            tx.insert(app.synza_stripe_customer, {
              synzaCustomerId: original.id,
              stripeCustomerId: "cus_a",
            }),
          );
      const calls: string[] = [];
      const provider = stripeClient((method) => {
        calls.push(method);
        return Response.json({ id: "cus_a", object: "customer", deleted: true });
      });
      let deleted = false;
      const fault: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db
            .serializableTransaction((tx) =>
              body({
                ...tx,
                delete: (table, id, options) => {
                  if (table._table === app.synza_customer._table) {
                    if (scenario === "rollback")
                      return Effect.fail(new JazzError({ operation: "delete", cause: "failure" }));
                    deleted = true;
                  }
                  return tx.delete(table, id, options);
                },
              }),
            )
            .pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (!deleted) return;
                  deleted = false;
                  yield* Effect.orDie(saveCustomer(db, app, { id: "org" }));
                  return yield* new JazzError({
                    operation: "serializableTransaction",
                    cause: "lost",
                  });
                }),
              ),
            ),
      };
      const notified = vi.fn();
      const result = yield* Effect.result(
        deleteCustomer(
          {
            db: fault,
            tables: app,
            on: { "*": notified },
            provider: { customer: customerProvider({ db: fault, tables: app, stripe: provider }) },
          },
          { id: "org" },
        ),
      );
      assert.isEmpty(notified.mock.calls);
      const customers = yield* db.all(app.synza_customer);
      const links = yield* db.all(app.synza_stripe_customer);
      const activity = yield* db.all(app.synza_activity_log.where({ kind: "customer.deleted" }));
      const activations = yield* db.all(
        app.synza_activity_log.where({ kind: "subscription.activated" }),
      );
      assert.lengthOf(activations, 1);
      assert.deepInclude(activations[0], {
        synzaCustomerId: original.id,
        subscriptionId: assignments[0].id,
        planVersionId: assignments[0].planVersionId,
      });
      assert.lengthOf(customers, 1);
      if (scenario === "rollback") {
        assert.isTrue(Result.isFailure(result));
        assert.deepStrictEqual(customers, [original]);
        assert.deepStrictEqual(links, [link]);
        const remaining = yield* db.all(app.synza_subscription);
        const allocations = yield* db.all(app.synza_entitlement);
        const summary = yield* getCustomer(customerReadContext(db, app), { id: "org" });
        assert.deepStrictEqual(remaining, assignments);
        assert.deepStrictEqual(allocations, [{ ...grant, balance: 3n }]);
        assert.deepInclude(summary?.entitlements[0], { featureId: "credits", remaining: 3n });
        assert.isEmpty(activity);
      } else {
        assert.deepStrictEqual(Result.getOrThrow(result), { success: true });
        assert.notStrictEqual(customers[0].id, original.id);
        assert.isEmpty(links);
        assert.isEmpty(
          yield* db.all(app.synza_subscription.where({ synzaCustomerId: original.id })),
        );
        assert.isEmpty(
          yield* db.all(app.synza_entitlement.where({ synzaCustomerId: original.id })),
        );
        assert.deepStrictEqual(
          activity.map((row) => row.synzaCustomerId),
          [original.id],
        );
      }
      assert.deepStrictEqual(calls, unlinked ? [] : ["DELETE"]);
    }),
);
