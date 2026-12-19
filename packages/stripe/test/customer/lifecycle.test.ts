import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Result } from "effect";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import { customerProvider, syncCustomer, observations } from "#customer/provider.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { retainCatalog } from "../../../synza/src/catalog/retention.ts";
import { deleteCustomer } from "../../../synza/src/customer/delete.ts";
import { upsertCustomer } from "../../../synza/src/customer/operations.ts";
import { getCustomer } from "../../../synza/src/customer/read.ts";
import type { CustomerInput } from "../../../synza/src/customer/save.ts";
import { free as dailyFree } from "../../../synza/test/customer/free.ts";
import { saveCustomer } from "../../../synza/test/customer/save.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import { stripeClient } from "../customer/client.ts";

const database = memoryDatabase({ app, permissions });
const profile = { id: "org", name: "Acme", upsertProviderCustomer: true };
const remote = (id: string, nativeId: string | null) =>
  Response.json({ object: "customer", id, metadata: { synza_customer_id: nativeId } });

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
      const { customer: accepted } = yield* saveCustomer(db, app, [], "usd", {
        id: "org",
        name,
        metadata: { tag: name },
      });
      yield* saveCustomer(db, app, [], "usd", {
        id: "org",
        name: "Local",
        metadata: { tag: "Local" },
      });
      yield* syncCustomer(db, app, provider, accepted);
    }
    assert.deepStrictEqual(sent, [
      ["/v1/customers", "First", "First"],
      ["/v1/customers/cus_one", "Second", "Second"],
    ]);
    const [local] = yield* db.all(app.synza_customer);
    assert.deepInclude(local, {
      name: "Local",
      metadata: { tag: "Local" },
    });
  }),
);

// @lat: [[stripe#Customer synchronization]]
it.effect(
  "syncs only on request, preserves the accepted profile after failure and reuses the link",
  () =>
    Effect.gen(function* () {
      const db = yield* database;
      const paths: string[] = [];
      let nativeId: string | null = null;
      const provider = stripeClient((method, path, body) => {
        paths.push(`${method} ${path}`);
        if (paths.length === 1)
          return Response.json(
            { error: { message: "invalid", type: "invalid_request_error" } },
            { status: 400 },
          );
        nativeId ??= body.get("metadata[synza_customer_id]");
        return remote("cus_one", nativeId);
      });
      const save = (input: CustomerInput) =>
        upsertCustomer(
          {
            db,
            tables: app,
            plans: [],
            currency: "usd",
            provider: { customer: customerProvider({ db, tables: app, stripe: provider }) },
          },
          input,
        );
      yield* save({ id: "org" });
      const [created] = yield* db.all(app.synza_customer);
      assert.isEmpty(paths);
      yield* Effect.flip(save(profile));
      const local = yield* getCustomer(db, app, { id: "org" });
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
      assert.deepInclude(mappings[0], { customerId: created.id, stripeCustomerId: "cus_one" });
    }),
);

// @lat: [[customerLifecycle#Verification]]
it.effect.each(["bind", "replace"] as const)(
  "does not accept a late creation after competing %s",
  (race) =>
    Effect.gen(function* () {
      const db = yield* database;
      const { customer: original } = yield* saveCustomer(db, app, [], "usd", { id: "org" });
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<Response>();
      const context = yield* Effect.context<never>();
      const provider = stripeClient(() => {
        Deferred.doneUnsafe(started, Effect.void);
        return Effect.runPromiseWith(context)(Deferred.await(finish));
      });
      const slow = yield* Effect.forkChild(
        Effect.result(syncCustomer(db, app, provider, original)),
      );
      yield* Deferred.await(started);
      const fast = stripeClient(() => remote("cus_winner", original.id));
      if (race === "bind") yield* syncCustomer(db, app, fast, original);
      else {
        yield* deleteCustomer(
          db,
          app,
          { id: "org" },
          customerProvider({ db, tables: app, stripe: fast }),
        );
        yield* saveCustomer(db, app, [], "usd", { id: "org" });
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

// @lat: [[customerLifecycle#Delete acceptance]]
it.effect("rejects a link established after an unlinked Delete resolves its target", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const { customer } = yield* saveCustomer(db, app, [], "usd", { id: "org" });
    const calls: string[] = [];
    const provider = stripeClient((method) => {
      calls.push(method);
      return remote("cus_new", customer.id);
    });
    const competing: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db
          .serializableTransaction(body)
          .pipe(Effect.tap(() => Effect.orDie(syncCustomer(db, app, provider, customer)))),
    };
    const failure = yield* Effect.flip(
      deleteCustomer(
        competing,
        app,
        { id: "org" },
        customerProvider({ db: competing, tables: app, stripe: provider }),
      ),
    );
    const customers = yield* db.all(app.synza_customer);
    const links = yield* db.all(app.synza_stripe_customer);
    assert.strictEqual(failure._tag, "CustomerMappingConflict");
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
      const db = yield* database;
      const { customer } = yield* saveCustomer(db, app, [], "usd", { id: "org" });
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
      const failure = yield* Effect.flip(syncCustomer(lost, app, client, customer));
      assert.strictEqual(failure._tag, "AcceptanceUnknown");
      assert.notInclude(JSON.stringify(failure), "lost");
      yield* syncCustomer(db, app, client, customer);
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
      const retained = yield* retainCatalog(db, app, [free, pack], "usd");
      const [, purchaseVersion] = retained.map(Result.getOrThrow);
      const requests: string[] = [];
      const provider = stripeClient((method, path, body) => {
        requests.push(`${method} ${path}`);
        return method === "POST"
          ? remote("cus_a", body.get("metadata[synza_customer_id]"))
          : Response.json({ id: "cus_a", object: "customer", deleted: true });
      });
      const seed = (customerId: string, mappingId: string, suffix: string) =>
        db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            const purchase = yield* tx.insert(app.synza_purchase, {
              quantity: 1n,
              interaction: "interactive",
              customerId,
              planVersionId: purchaseVersion.planVersionId,
              acceptedAt: new Date(0),
            });
            yield* tx.insert(app.synza_stripe_purchase, {
              purchaseId: purchase.id,
              paymentRoute: "direct",
            });
            yield* tx.insert(app.synza_stripe_subscription, {
              stripeCustomerMappingId: mappingId,
              paymentRoute: "direct",
              stripeSubscriptionId: `sub_${suffix}`,
            });
            yield* tx.insert(app.synza_stripe_payment_method, {
              customerId,
              stripePaymentMethodId: `pm_${suffix}`,
              type: "card",
            });
            yield* tx.insert(app.synza_stripe_invoice, {
              customerId,
              stripeInvoiceId: `in_${suffix}`,
              createdAt: new Date(0),
              periodStartAt: new Date(0),
              periodEndAt: new Date(1),
              currency: "usd",
              amountPaid: 0n,
              amount: 0n,
              amountRemaining: 0n,
            });
          }),
        );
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
      const { customer: other } = yield* saveCustomer(db, app, [free], "usd", { id: "other" });
      const otherLink = yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_stripe_customer, { customerId: other.id, stripeCustomerId: "cus_b" }),
      );
      yield* seed(other.id, otherLink.id, "b");
      const expected = yield* records;
      yield* upsertCustomer(
        {
          db,
          tables: app,
          plans: [free],
          currency: "usd",
          provider: { customer: customerProvider({ db, tables: app, stripe: provider }) },
        },
        profile,
      );
      const [{ id: customerId }] = yield* db.all(app.synza_customer.where({ customerId: "org" }));
      const [mapping] = yield* db.all(app.synza_stripe_customer.where({ customerId }));
      yield* seed(customerId, mapping.id, "a");
      yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_stripe_webhook_event, {
          stripeEventId: "evt",
          eventType: "customer.created",
          stripeResourceId: "cus_a",
          status: "processed",
          payload: {},
          attemptCount: 1,
          claimedAt: new Date(0),
        }),
      );
      const result = yield* deleteCustomer(
        db,
        app,
        { id: "org" },
        customerProvider({ db, tables: app, stripe: provider }),
      );
      assert.deepStrictEqual(result, { success: true });
      const remaining = yield* records;
      assert.deepStrictEqual(remaining, expected);
      const activity = yield* db.all(app.synza_activity_log.where({ customerId }));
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
          db,
          app,
          { id: "org" },
          customerProvider({ db, tables: app, stripe: provider }),
        ),
      );
      assert.strictEqual(absent._tag, "MissingCustomer");
      assert.deepStrictEqual(requests, ["POST /v1/customers", "DELETE /v1/customers/cus_a"]);
    }),
);

// @lat: [[customer#Customer summaries]]
it.effect("attributes local observations only to the bound assignment and Stripe item", () =>
  Effect.gen(function* () {
    const db = yield* database;

    const paid = plan({ id: "pro", prices: [{ amount: 5, interval: "month" }] });
    const [published] = yield* retainCatalog(db, app, [paid], "usd");
    const {
      customer: { id: customerId },
    } = yield* saveCustomer(db, app, [], "usd", { id: "org" });
    const period = { currentPeriodStartAt: new Date(0), currentPeriodEndAt: new Date(1000) };
    const link = yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const mapping = yield* tx.insert(app.synza_stripe_customer, {
          customerId,
          stripeCustomerId: "cus_a",
        });
        const assignment = yield* tx.insert(app.synza_subscription, {
          customerId,
          planVersionId: Result.getOrThrow(published).planVersionId,
          phase: "accepted",
          eligibility: "eligible",
          activatedAt: new Date(0),
          billingInterval: "month",
          billingIntervalCount: 1,
        });
        return yield* tx.insert(app.synza_stripe_subscription, {
          stripeCustomerMappingId: mapping.id,
          paymentRoute: "direct",
          currentAssignmentId: assignment.id,
          stripeSubscriptionId: "sub_a",
          status: "active",
          ...period,
        });
      }),
    );
    const read = getCustomer(db, app, { id: "org" }, observations.bind(null, app));
    const unbound = yield* read;
    assert.deepInclude(unbound?.subscriptions[0], {
      billingStatus: "active",
      currentPeriodStart: null,
      currentPeriodEnd: null,
    });
    yield* db.serializableTransaction((tx) =>
      tx.update(app.synza_stripe_subscription, link.id, { stripeSubscriptionItemId: "si_a" }),
    );
    const bound = yield* read;
    assert.deepInclude(bound?.subscriptions[0], {
      billingStatus: "active",
      currentPeriodStart: period.currentPeriodStartAt,
      currentPeriodEnd: period.currentPeriodEndAt,
    });
    const { customer: other } = yield* saveCustomer(db, app, [], "usd", { id: "other" });
    yield* db.serializableTransaction((tx) =>
      tx.update(app.synza_stripe_customer, link.stripeCustomerMappingId, { customerId: other.id }),
    );
    const failure = yield* Effect.flip(read);
    assert.strictEqual(failure._tag, "CustomerMappingConflict");
  }),
);

// @lat: [[stripe#Customer synchronization]]
it.effect(
  "refuses an already owned Stripe identity and sends no mutation through ambiguous links",
  () =>
    Effect.gen(function* () {
      const db = yield* database;
      const { customer: owner } = yield* saveCustomer(db, app, [], "usd", { id: "owner" });
      const { customer: other } = yield* saveCustomer(db, app, [], "usd", { id: "other" });
      const link = (customerId: string) =>
        db.serializableTransaction((tx) =>
          tx.insert(app.synza_stripe_customer, { customerId, stripeCustomerId: "cus_taken" }),
        );
      const accepted = yield* link(owner.id);
      const requests: string[] = [];
      const provider = stripeClient((method) => {
        requests.push(method);
        return remote("cus_taken", other.id);
      });
      const rejected = yield* Effect.flip(syncCustomer(db, app, provider, other));
      assert.strictEqual(rejected._tag, "CustomerMappingConflict");
      const links = yield* db.all(app.synza_stripe_customer);
      assert.deepStrictEqual(links, [accepted]);
      yield* link(other.id);
      const sync = yield* Effect.flip(syncCustomer(db, app, provider, owner));
      const deletion = yield* Effect.flip(
        deleteCustomer(
          db,
          app,
          { id: "owner" },
          customerProvider({ db, tables: app, stripe: provider }),
        ),
      );
      assert.strictEqual(sync._tag, "CustomerMappingConflict");
      assert.strictEqual(deletion._tag, "CustomerMappingConflict");
      assert.deepStrictEqual(requests, ["POST"]);
    }),
);

// @lat: [[customerLifecycle#Delete acceptance]]
it.effect.each(["failure", "relink", "replacement"] as const)(
  "preserves local state across provider cleanup: %s",
  (race) =>
    Effect.gen(function* () {
      const db = yield* database;
      const { customer: original } = yield* saveCustomer(db, app, [], "usd", { id: "org" });
      const link = yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_stripe_customer, {
          customerId: original.id,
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
            db,
            app,
            { id: "org" },
            customerProvider({ db, tables: app, stripe: provider }),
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
        yield* saveCustomer(db, app, [], "usd", { id: "org" });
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
it.effect.each(["rollback", "response loss"] as const)(
  "checks final local deletion after provider success: %s",
  (scenario) =>
    Effect.gen(function* () {
      const db = yield* database;
      yield* retainCatalog(db, app, [dailyFree], "usd");
      const { customer: original } = yield* saveCustomer(db, app, [dailyFree], "usd", {
        id: "org",
      });
      const [grant] = yield* db.all(app.synza_entitlement);
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_entitlement, grant.id, { balance: 3n }),
      );
      const assignments = yield* db.all(app.synza_subscription);
      const link = yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_stripe_customer, {
          customerId: original.id,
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
                  yield* Effect.orDie(saveCustomer(db, app, [], "usd", { id: "org" }));
                  return yield* new JazzError({
                    operation: "serializableTransaction",
                    cause: "lost",
                  });
                }),
              ),
            ),
      };
      const result = yield* Effect.result(
        deleteCustomer(
          fault,
          app,
          { id: "org" },
          customerProvider({ db: fault, tables: app, stripe: provider }),
        ),
      );
      const customers = yield* db.all(app.synza_customer);
      const links = yield* db.all(app.synza_stripe_customer);
      const activity = yield* db.all(app.synza_activity_log.where({ kind: "customer.deleted" }));
      assert.lengthOf(customers, 1);
      if (scenario === "rollback") {
        assert.isTrue(Result.isFailure(result));
        assert.deepStrictEqual(customers, [original]);
        assert.deepStrictEqual(links, [link]);
        const remaining = yield* db.all(app.synza_subscription);
        const allocations = yield* db.all(app.synza_entitlement);
        const summary = yield* getCustomer(db, app, { id: "org" }, observations.bind(null, app));
        assert.deepStrictEqual(remaining, assignments);
        assert.deepStrictEqual(allocations, [{ ...grant, balance: 3n }]);
        assert.deepInclude(summary?.entitlements[0], { featureId: "credits", remaining: 3n });
        assert.isEmpty(activity);
      } else {
        assert.deepStrictEqual(Result.getOrThrow(result), { success: true });
        assert.notStrictEqual(customers[0].id, original.id);
        assert.isEmpty(links);
        assert.deepStrictEqual(
          activity.map((row) => row.customerId),
          [original.id],
        );
      }
      assert.deepStrictEqual(calls, ["DELETE"]);
    }),
);
