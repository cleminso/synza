import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { prepareStripeCustomerRemoval } from "#customer/removeStripeCustomer.command.ts";
import { synchronizeCustomer } from "#customer/syncStripeCustomer.command.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";

const fixture = Effect.fnUntraced(function* (associated = true) {
  const db = yield* openWebhookStore();
  const customer = yield* db.serializableTransaction((tx) =>
    Effect.gen(function* () {
      const customer = yield* tx.insert(app.synza_customers, {
        customerId: crypto.randomUUID(),
        email: "first@example.test",
        name: "First",
        metadata: { introduced: "first" },
        billingSequence: 0n,
        recordedAt: new Date(0),
        updatedAt: new Date(0),
      });
      if (associated)
        yield* tx.insert(app.synza_stripe_customer, {
          customerId: customer.id,
          stripeCustomerId: "cus_profile",
          recordedAt: new Date(0),
          updatedAt: new Date(0),
        });
      return customer;
    }),
  );
  const remote = {
    id: "cus_profile",
    livemode: false,
    email: "",
    name: "",
    metadata: { unrelated: "preserved" } as Record<string, string>,
    deleted: false,
  };
  const writes: Array<{ path: string; key: string; body: URLSearchParams }> = [];
  const deletions: string[] = [];
  let loseResponse = false;
  let afterWrite: (() => Promise<void>) | undefined;
  const httpClient: Stripe.HttpClient = {
    getClientName: () => "profile-convergence",
    makeRequest: async (_host, _port, path, method, headers, body) => {
      const url = new URL(path, "https://stripe.invalid");
      let data: unknown;
      if (url.pathname === "/v1/account") data = { id: "acct_local" };
      else if (url.pathname === "/v1/balance") data = { livemode: false };
      else if (url.pathname === "/v1/customers" && method === "GET")
        data = { object: "list", data: [{ ...remote }], has_more: false };
      else if (["/v1/checkout/sessions", "/v1/subscription_schedules"].includes(url.pathname))
        data = { object: "list", data: [], has_more: false };
      else if (
        (url.pathname === "/v1/customers" && method === "POST") ||
        url.pathname === "/v1/customers/cus_profile"
      ) {
        if (method === "POST") {
          const params = new URLSearchParams(body);
          const key = String(headers["Idempotency-Key"]);
          writes.push({ path: url.pathname, key, body: params });
          remote.email = params.get("email") ?? remote.email;
          remote.name = params.get("name") ?? remote.name;
          for (const [key, value] of params) {
            const match = /^metadata\[(.*)\]$/.exec(key);
            if (match) {
              if (value) remote.metadata[match[1]!] = value;
              else delete remote.metadata[match[1]!];
            }
          }
          const response = { ...remote, metadata: { ...remote.metadata } };
          await afterWrite?.();
          if (loseResponse) throw new Error("Lost response");
          data = response;
        } else {
          if (method === "DELETE") {
            deletions.push(url.pathname);
            remote.deleted = true;
          } else if (method !== "GET") {
            throw new Error(`Unexpected request: ${method} ${path}`);
          }
          data = { ...remote };
        }
      } else throw new Error(`Unexpected request: ${method} ${path}`);
      return {
        getStatusCode: () => 200,
        getHeaders: () => ({}),
        getRawResponse: () => data,
        toJSON: async () => data,
        toStream: () => {
          throw new Error("Unexpected stream.");
        },
      };
    },
  };
  return {
    db,
    customer,
    remote,
    writes,
    deletions,
    options: {
      db,
      tables: app,
      apiKey: "unused-local-key",
      stripeConfig: { httpClient, maxNetworkRetries: 0 },
    },
    loseResponse: (value: boolean) => {
      loseResponse = value;
    },
    afterWrite: (value: () => Promise<void>) => {
      afterWrite = value;
    },
  };
});

// Real Jazz storage and an SDK HTTP double; no live Stripe evidence.
describe("latest accepted Customer profile", () => {
  it.effect("clears a confirmed creation rejection after the sender stops", () =>
    Effect.gen(function* () {
      const f = yield* fixture(false);
      const original = f.options.stripeConfig.httpClient.makeRequest;
      f.options.stripeConfig.httpClient.makeRequest = async (...args) => {
        if (
          args[3] !== "POST" ||
          new URL(args[2], "https://stripe.invalid").pathname !== "/v1/customers"
        )
          return original(...args);
        const data = {
          error: {
            type: "invalid_request_error",
            code: "parameter_invalid_empty",
            message: "Rejected profile.",
          },
        };
        return {
          getStatusCode: () => 400,
          getHeaders: () => ({}),
          getRawResponse: () => data,
          toJSON: async () => data,
          toStream: () => {
            throw new Error("Unexpected stream.");
          },
        };
      };
      const result = yield* Effect.result(synchronizeCustomer(f.options, f.customer.id));
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure.code, "INVALID_INPUT");
      const association = (yield* billingState(f.db)).stripeCustomers[0]!;
      assert.isNull(association.stripeCustomerId);
      assert.isNull(association.pendingRequestId);
      f.options.stripeConfig.httpClient.makeRequest = original;
      yield* synchronizeCustomer(f.options, f.customer.id);
      assert.strictEqual(
        (yield* billingState(f.db)).stripeCustomers[0]!.stripeCustomerId,
        f.remote.id,
      );
    }),
  );
  it.effect("supersedes a stopped unknown update and clears possibly introduced keys", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.loseResponse(true);
      assert.strictEqual(
        (yield* Effect.result(synchronizeCustomer(f.options, f.customer.id)))._tag,
        "Failure",
      );
      const originalWrites = f.writes.slice();
      assert.isAbove(originalWrites.length, 0);
      for (const write of originalWrites) {
        assert.strictEqual(write.key, originalWrites[0]!.key);
        assert.strictEqual(write.body.toString(), originalWrites[0]!.body.toString());
      }
      yield* f.db.serializableTransaction((tx) =>
        tx.update(app.synza_customers, f.customer.id, {
          email: "latest@example.test",
          metadata: { current: "latest" },
        }),
      );
      // The old profile no longer exists at Stripe. Do not verify it before writing latest.
      f.remote.email = "changed remotely";
      f.loseResponse(false);
      yield* synchronizeCustomer(f.options, f.customer.id);
      const latestWrites = f.writes.slice(originalWrites.length);
      assert.lengthOf(latestWrites, 1);
      assert.notStrictEqual(originalWrites[0]!.key, latestWrites[0]!.key);
      assert.strictEqual(latestWrites[0]!.body.get("metadata[introduced]"), "");
      assert.strictEqual(f.remote.email, "latest@example.test");
      assert.deepStrictEqual(f.remote.metadata, {
        unrelated: "preserved",
        current: "latest",
        synza_customer_id: f.customer.id,
        synza_customer_request_id: latestWrites[0]!.key,
      });
      assert.deepStrictEqual((yield* billingState(f.db)).stripeCustomers[0]!.ownedMetadataKeys, [
        "current",
      ]);
    }),
  );
  it.effect("writes on every explicit sync of the same accepted profile", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* synchronizeCustomer(f.options, f.customer.id);
      yield* synchronizeCustomer(f.options, f.customer.id);
      assert.lengthOf(f.writes, 2);
      assert.notStrictEqual(f.writes[0]!.key, f.writes[1]!.key);
    }),
  );
  it.effect("converges when the accepted profile changes during a successful send", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      f.afterWrite(async () => {
        await run(
          f.db.serializableTransaction((tx) =>
            tx.update(app.synza_customers, f.customer.id, {
              email: "latest@example.test",
              metadata: { current: "latest" },
            }),
          ),
        );
      });
      yield* synchronizeCustomer(f.options, f.customer.id);
      assert.lengthOf(f.writes, 2);
      assert.strictEqual(f.remote.email, "latest@example.test");
      assert.isUndefined(f.remote.metadata.introduced);
    }),
  );
  it.effect("converges an explicit clear accepted during a successful send", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      f.afterWrite(async () => {
        await run(
          f.db.serializableTransaction((tx) =>
            tx.update(app.synza_customers, f.customer.id, {
              metadata: { introduced: "first", unrelated: "" },
            }),
          ),
        );
      });
      yield* synchronizeCustomer(f.options, f.customer.id);
      assert.lengthOf(f.writes, 2);
      assert.isUndefined(f.remote.metadata.unrelated);
      assert.sameMembers((yield* billingState(f.db)).stripeCustomers[0]!.ownedMetadataKeys, [
        "introduced",
        "unrelated",
      ]);
    }),
  );
  it.effect("a stale completion cannot shrink a successor's metadata ownership", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      let introducedSuccessor = false;
      const interleaved: JazzDb = {
        ...f.db,
        serializableTransaction: (body) =>
          f.db.serializableTransaction(body).pipe(
            Effect.tap(
              Effect.gen(function* () {
                if (introducedSuccessor) return;
                const association = (yield* billingState(f.db)).stripeCustomers[0];
                if (!association?.pendingSenderStopped) return;
                introducedSuccessor = true;
                yield* f.db.serializableTransaction((tx) =>
                  tx.update(app.synza_customers, f.customer.id, {
                    metadata: { successor: "new" },
                  }),
                );
                f.loseResponse(true);
                yield* Effect.result(synchronizeCustomer(f.options, f.customer.id));
                f.loseResponse(false);
              }),
            ),
          ),
      };
      yield* synchronizeCustomer({ ...f.options, db: interleaved }, f.customer.id);
      const pending = (yield* billingState(f.db)).stripeCustomers[0]!;
      assert.isTrue(introducedSuccessor);
      assert.sameMembers(pending.ownedMetadataKeys, ["introduced", "successor"]);
      assert.strictEqual(pending.pendingRequestId, f.writes[1]!.key);
      yield* synchronizeCustomer(f.options, f.customer.id);
      assert.deepStrictEqual((yield* billingState(f.db)).stripeCustomers[0]!.ownedMetadataKeys, [
        "successor",
      ]);
      assert.isUndefined(f.remote.metadata.introduced);
    }),
  );
  it.effect.each([
    "zero",
    "ambiguous",
    "wrongRequest",
    "wrongCustomer",
    "wrongLivemode",
    "wrongAccount",
    "otherOwner",
  ] as const)("blocks uncertain creation with %s exact identity matches", (scenario) =>
    Effect.gen(function* () {
      const f = yield* fixture(false);
      f.loseResponse(true);
      yield* Effect.result(synchronizeCustomer(f.options, f.customer.id));
      f.loseResponse(false);
      const before = (yield* billingState(f.db)).stripeCustomers.find(
        (row) => row.customerId === f.customer.id,
      )!;
      const originalWrites = f.writes.slice();
      assert.isAbove(originalWrites.length, 0);
      for (const write of originalWrites) {
        assert.strictEqual(write.path, "/v1/customers");
        assert.strictEqual(write.key, before.pendingRequestId);
        assert.strictEqual(write.body.toString(), originalWrites[0]!.body.toString());
      }
      if (scenario === "otherOwner")
        yield* f.db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            const otherCustomer = yield* tx.insert(app.synza_customers, {
              customerId: crypto.randomUUID(),
              billingSequence: 0n,
              recordedAt: new Date(0),
              updatedAt: new Date(0),
            });
            yield* tx.insert(app.synza_stripe_customer, {
              customerId: otherCustomer.id,
              stripeCustomerId: f.remote.id,
              recordedAt: new Date(0),
              updatedAt: new Date(0),
            });
          }),
        );
      const associationsBeforeRecovery = (yield* billingState(f.db)).stripeCustomers;
      const original = f.options.stripeConfig.httpClient.makeRequest;
      f.options.stripeConfig.httpClient.makeRequest = async (...args) => {
        const path = new URL(args[2], "https://stripe.invalid").pathname;
        const changedAccount = scenario === "wrongAccount" && path === "/v1/account";
        if (args[3] !== "GET" || (path !== "/v1/customers" && !changedAccount))
          return original(...args);
        const candidate = {
          ...f.remote,
          ...(scenario === "wrongLivemode" ? { livemode: true } : {}),
          metadata: {
            ...f.remote.metadata,
            ...(scenario === "wrongRequest"
              ? { synza_customer_request_id: crypto.randomUUID() }
              : {}),
            ...(scenario === "wrongCustomer" ? { synza_customer_id: crypto.randomUUID() } : {}),
          },
        };
        const data = changedAccount
          ? { id: "acct_other" }
          : {
              object: "list",
              has_more: false,
              data:
                scenario === "zero"
                  ? []
                  : scenario === "ambiguous"
                    ? [candidate, { ...candidate, id: "cus_other" }]
                    : [candidate],
            };
        return {
          getStatusCode: () => 200,
          getHeaders: () => ({}),
          getRawResponse: () => data,
          toJSON: async () => data,
          toStream: () => {
            throw new Error("Unexpected stream.");
          },
        };
      };
      const result = yield* Effect.result(synchronizeCustomer(f.options, f.customer.id));
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
        assert.strictEqual(
          result.failure.message,
          scenario === "otherOwner"
            ? "The Stripe Customer already belongs to another Customer."
            : scenario === "wrongAccount"
              ? "The original Stripe synchronization sender or destination is unconfirmed."
              : "The original Stripe Customer result is unconfirmed.",
        );
      }
      assert.deepStrictEqual(f.writes, originalWrites);
      const after = (yield* billingState(f.db)).stripeCustomers.find(
        (row) => row.customerId === f.customer.id,
      )!;
      assert.isNull(after.stripeCustomerId);
      assert.deepStrictEqual(after, before);
      assert.deepStrictEqual(
        (yield* billingState(f.db)).stripeCustomers,
        associationsBeforeRecovery,
      );
    }),
  );
  it.effect("recovers creation identity after profile replacement without a second create", () =>
    Effect.gen(function* () {
      const f = yield* fixture(false);
      f.loseResponse(true);
      yield* Effect.result(synchronizeCustomer(f.options, f.customer.id));
      const originalWrites = f.writes.slice();
      yield* f.db.serializableTransaction((tx) =>
        tx.update(app.synza_customers, f.customer.id, {
          email: "latest@example.test",
          metadata: { current: "latest" },
        }),
      );
      f.remote.email = "changed remotely";
      f.loseResponse(false);
      yield* synchronizeCustomer(f.options, f.customer.id);
      assert.deepStrictEqual(f.writes.slice(0, originalWrites.length), originalWrites);
      const recoveryWrites = f.writes.slice(originalWrites.length);
      assert.lengthOf(recoveryWrites, 1);
      assert.strictEqual(recoveryWrites[0]!.path, "/v1/customers/cus_profile");
      assert.notStrictEqual(recoveryWrites[0]!.key, originalWrites[0]!.key);
      assert.strictEqual(f.remote.email, "latest@example.test");
    }),
  );
  it.effect("removal binds uncertain creation without sending the replacement profile", () =>
    Effect.gen(function* () {
      const f = yield* fixture(false);
      f.loseResponse(true);
      yield* Effect.result(synchronizeCustomer(f.options, f.customer.id));
      const originalWrites = f.writes.slice();
      const removalId = crypto.randomUUID();
      yield* f.db.serializableTransaction((tx) =>
        tx.update(app.synza_customers, f.customer.id, {
          removalId,
          email: "replacement@example.test",
          metadata: {},
        }),
      );
      f.remote.email = "changed remotely";
      f.loseResponse(false);
      const accept = yield* prepareStripeCustomerRemoval(f.options, f.customer.id, removalId);
      yield* f.db.serializableTransaction(accept);
      assert.deepStrictEqual(f.writes, originalWrites);
      assert.deepStrictEqual(f.deletions, ["/v1/customers/cus_profile"]);
      assert.isTrue(f.remote.deleted);
    }),
  );
});
