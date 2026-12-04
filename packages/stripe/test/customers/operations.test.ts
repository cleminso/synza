import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { billingTransaction } from "synza/jazz";

import { createStripeCustomerPortalSession } from "../../src/customers/portal.ts";
import { prepareStripeCustomerRemoval } from "../../src/customers/remove.ts";
import { synchronizeCustomer } from "../../src/customers/synchronize.ts";
import { app, billingStore, customerResult, provider } from "./provider.fixture.ts";

describe("Stripe Customer operations", () => {
  // @lat: [[provider#Customer synchronization]]
  it("sends accepted full profiles and preserves lifetime metadata ownership", async () => {
    const store = await billingStore();
    try {
      const customer = await Effect.runPromise(
        billingTransaction(store.db, (tx) =>
          tx.insert(app.synza_customers, {
            customerId: "host",
            email: "accepted@example.test",
            metadata: { first: "one" },
          }),
        ),
      );
      const remote = provider(customerResult);
      const options = {
        db: store.db,
        tables: app,
        apiKey: "sk_test_local",
        stripeConfig: remote.stripeConfig,
      };
      await Effect.runPromise(synchronizeCustomer(options, customer.id));
      await Effect.runPromise(
        billingTransaction(store.db, (tx) =>
          tx.update(app.synza_customers, customer.id, { email: "", metadata: { second: "two" } }),
        ),
      );
      await Effect.runPromise(synchronizeCustomer(options, customer.id));
      await Effect.runPromise(synchronizeCustomer(options, customer.id));
      const writes = remote.requests.filter((request) => request.method === "POST");
      expect(writes).toHaveLength(3);
      expect(writes[0]?.path).toBe("/v1/customers");
      expect(writes[1]?.path).toBe("/v1/customers/cus_test");
      expect(writes[1]?.body.get("email")).toBe("");
      expect(writes[1]?.body.get("metadata[first]")).toBe("");
      expect(writes[2]?.body.get("metadata[second]")).toBe("two");
      const associations = await Effect.runPromise(store.db.all(app.synza_stripe_customer));
      expect(associations).toHaveLength(1);
      expect(associations[0]?.ownedMetadataKeys).toEqual(["first", "second"]);
      expect(associations[0]?.pendingRequestId).toBeNull();
      expect(await Effect.runPromise(store.db.all(app.synza_customers))).toHaveLength(1);
    } finally {
      await store.close();
    }
  });

  // @lat: [[stripeExecution#Completion and recovery]]
  it("recovers the original creation without replacement creation or setup", async () => {
    const store = await billingStore();
    try {
      const customer = await Effect.runPromise(
        billingTransaction(store.db, (tx) =>
          tx.insert(app.synza_customers, { customerId: "host" }),
        ),
      );
      let original: ReturnType<typeof customerResult> | undefined;
      const remote = provider((request) => {
        if (request.method === "POST" && request.path === "/v1/customers") {
          original = customerResult(request);
          throw new Error("Lost creation response");
        }
        if (request.method === "GET" && request.path === "/v1/customers") {
          return { object: "list", data: original ? [original] : [], has_more: false };
        }
        return customerResult(request);
      });
      const options = {
        db: store.db,
        tables: app,
        apiKey: "sk_test_local",
        stripeConfig: remote.stripeConfig,
      };
      expect(
        (await Effect.runPromise(Effect.result(synchronizeCustomer(options, customer.id))))._tag,
      ).toBe("Failure");
      const [pending] = await Effect.runPromise(store.db.all(app.synza_stripe_customer));
      expect(pending?.pendingRequestId).toBe(original?.metadata.synza_customer_request_id);
      expect(pending?.pendingSenderStopped).toBe(true);
      const creationRequests = remote.requests.filter(
        (request) => request.method === "POST" && request.path === "/v1/customers",
      );
      expect(creationRequests.length).toBeGreaterThan(0);
      expect(new Set(creationRequests.map((request) => request.requestId))).toEqual(
        new Set([pending!.pendingRequestId]),
      );
      expect(new Set(creationRequests.map((request) => request.body.toString())).size).toBe(1);
      await Effect.runPromise(synchronizeCustomer(options, customer.id));
      const [bound] = await Effect.runPromise(store.db.all(app.synza_stripe_customer));
      expect(bound?.stripeCustomerId).toBe("cus_test");
      expect(bound?.pendingRequestId).toBeNull();
      expect(
        remote.requests.filter(
          (request) => request.method === "POST" && request.path === "/v1/customers",
        ),
      ).toEqual(creationRequests);
    } finally {
      await store.close();
    }
  });

  // @lat: [[provider#Customer synchronization]]
  it("does not treat missing recovery evidence as permission to recreate", async () => {
    const store = await billingStore();
    try {
      const requestId = crypto.randomUUID();
      const customer = await Effect.runPromise(
        billingTransaction(store.db, (tx) =>
          Effect.gen(function* () {
            const row = yield* tx.insert(app.synza_customers, { customerId: "host" });
            yield* tx.insert(app.synza_stripe_customer, {
              customerId: row.id,
              accountId: "acct_test",
              livemode: false,
              pendingRequestId: requestId,
              pendingSenderStopped: true,
            });
            return row;
          }),
        ),
      );
      const remote = provider(() => ({ object: "list", data: [], has_more: false }));
      const result = await Effect.runPromise(
        Effect.result(
          synchronizeCustomer(
            {
              db: store.db,
              tables: app,
              apiKey: "sk_test_local",
              stripeConfig: remote.stripeConfig,
            },
            customer.id,
          ),
        ),
      );
      expect(result._tag).toBe("Failure");
      expect(remote.requests.every((request) => request.method === "GET")).toBe(true);
      const [retained] = await Effect.runPromise(store.db.all(app.synza_stripe_customer));
      expect(retained?.pendingRequestId).toBe(requestId);
      expect(retained?.stripeCustomerId).toBeNull();
    } finally {
      await store.close();
    }
  });

  // @lat: [[openCustomerPortal]]
  it("issues independent verified portal sessions from the accepted association", async () => {
    const store = await billingStore();
    try {
      const customer = await Effect.runPromise(
        billingTransaction(store.db, (tx) =>
          Effect.gen(function* () {
            const row = yield* tx.insert(app.synza_customers, { customerId: "host" });
            yield* tx.insert(app.synza_stripe_customer, {
              customerId: row.id,
              stripeCustomerId: "cus_test",
              accountId: "acct_test",
              livemode: false,
            });
            return row;
          }),
        ),
      );
      const remote = provider((request) => ({
        id: "bps_test",
        object: "billing_portal.session",
        customer: request.body.get("customer"),
        return_url: request.body.get("return_url"),
        livemode: false,
        url: "https://billing.stripe.com/p/session",
      }));
      const options = {
        db: store.db,
        tables: app,
        apiKey: "sk_test_local",
        stripeConfig: remote.stripeConfig,
        livemode: false,
      };
      const first = await Effect.runPromise(
        createStripeCustomerPortalSession(options, customer.id, "https://host.test/billing"),
      );
      await Effect.runPromise(
        createStripeCustomerPortalSession(options, customer.id, "https://host.test/billing"),
      );
      expect(first.url).toBe("https://billing.stripe.com/p/session");
      expect(remote.requests).toHaveLength(2);
      expect(
        remote.requests.every((request) => request.path === "/v1/billing_portal/sessions"),
      ).toBe(true);
      expect(remote.requests[0]?.requestId).not.toBe(remote.requests[1]?.requestId);
    } finally {
      await store.close();
    }
  });

  // @lat: [[storage#Customer removal acceptance]]
  it("fences an absence cleanup proof against a later association", async () => {
    const store = await billingStore();
    try {
      const removalId = crypto.randomUUID();
      const customer = await Effect.runPromise(
        billingTransaction(store.db, (tx) =>
          tx.insert(app.synza_customers, { customerId: "host", removalId }),
        ),
      );
      const accept = await Effect.runPromise(
        prepareStripeCustomerRemoval(
          { db: store.db, tables: app, apiKey: "unused" },
          customer.id,
          removalId,
        ),
      );
      await Effect.runPromise(
        billingTransaction(store.db, (tx) =>
          tx.insert(app.synza_stripe_customer, {
            customerId: customer.id,
            stripeCustomerId: "cus_later",
            accountId: "acct_test",
            livemode: false,
          }),
        ),
      );
      const result = await Effect.runPromise(Effect.result(billingTransaction(store.db, accept)));
      expect(result._tag).toBe("Failure");
      expect(await Effect.runPromise(store.db.all(app.synza_stripe_customer))).toHaveLength(1);
    } finally {
      await store.close();
    }
  });
});
