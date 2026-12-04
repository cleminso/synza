import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { currentReadyVersions, plan } from "synza/catalog";

import { previewCatalog, publishCatalog } from "../../src/catalog/publication.ts";
import { reconcileCatalogRequest } from "../../src/catalog/recoverPublication.ts";
import { app, billingStore, provider } from "../customers/provider.fixture.ts";

describe("Stripe catalog publication", () => {
  const plans = [plan({ id: "paid", includes: [], price: { amount: 12, interval: "month" } })];

  // @lat: [[publishCatalog#Goal and invocation]]
  it("previews without retaining versions, claims, or provider writes", async () => {
    const store = await billingStore();
    try {
      const remote = provider(() => {
        throw new Error("Unexpected provider operation");
      });
      const preview = await Effect.runPromise(
        previewCatalog({
          jazz: store.jazz,
          app,
          stripe: remote.stripe,
          plans,
          taxTreatment: "exclusive",
        }),
      );
      expect(preview.plans[0]?.publication).toBe("incomplete");
      expect(await Effect.runPromise(store.db.all(app.synza_products))).toEqual([]);
      expect(await Effect.runPromise(store.db.all(app.synza_stripe_product))).toEqual([]);
      expect(remote.requests.every((request) => request.method === "GET")).toBe(true);
    } finally {
      await store.close();
    }
  });

  // @lat: [[stripeExecution#Completion and recovery#Catalog recovery limits]]
  it("retains partial publication and blocks replacement work; recovery never accepts readiness", async () => {
    const store = await billingStore();
    try {
      let product: Record<string, unknown> | undefined;
      const remote = provider((request) => {
        if (request.method === "POST" && request.path === "/v1/products") {
          product = {
            id: "prod_test",
            active: true,
            livemode: false,
            name: request.body.get("name"),
            metadata: {
              synza_catalog_request: request.body.get("metadata[synza_catalog_request]"),
              synza_plan: request.body.get("metadata[synza_plan]"),
            },
          };
          throw new Error("Lost Product response");
        }
        if (request.path === "/v1/products/prod_test") return product;
        throw new Error("Unexpected provider operation");
      });
      const options = {
        jazz: store.jazz,
        app,
        stripe: remote.stripe,
        plans,
        taxTreatment: "exclusive" as const,
      };
      const first = await Effect.runPromise(Effect.result(publishCatalog(options)));
      expect(first._tag).toBe("Failure");
      const [version] = await Effect.runPromise(store.db.all(app.synza_products));
      const [mapping] = await Effect.runPromise(store.db.all(app.synza_stripe_product));
      expect(version?.publishedAt).toBeNull();
      expect(mapping?.publicationClaim).toBeTruthy();
      expect(mapping?.pendingPhase).toBe("product");
      const productRequests = remote.requests.filter((request) => request.method === "POST");
      expect(productRequests.length).toBeGreaterThan(0);
      expect(new Set(productRequests.map((request) => request.requestId))).toEqual(
        new Set([`${mapping!.publicationClaim}:product`]),
      );
      expect(new Set(productRequests.map((request) => request.body.toString())).size).toBe(1);
      await Effect.runPromise(Effect.result(publishCatalog(options)));
      expect(remote.requests.filter((request) => request.method === "POST")).toEqual(
        productRequests,
      );
      await Effect.runPromise(
        reconcileCatalogRequest({
          jazz: store.jazz,
          app,
          stripe: remote.stripe,
          planVersionId: version!.id,
          requestId: `${mapping!.publicationClaim}:product`,
          resourceId: "prod_test",
        }),
      );
      const [recovered] = await Effect.runPromise(store.db.all(app.synza_stripe_product));
      expect(recovered?.stripeProductId).toBe("prod_test");
      expect(recovered?.publicationClaim).toBeNull();
      expect(recovered?.mappingVerifiedAt).toBeNull();
      expect(
        (await Effect.runPromise(store.db.all(app.synza_products)))[0]?.publishedAt,
      ).toBeNull();
      expect(remote.requests.filter((request) => request.method === "POST")).toEqual(
        productRequests,
      );
      // Retained versions remain accepted independently from readiness.
      expect(await Effect.runPromise(store.db.all(app.synza_products))).toHaveLength(1);
    } finally {
      await store.close();
    }
  });

  it("preserves native direct-operation failures rather than a SynzaError blanket", async () => {
    const store = await billingStore();
    try {
      const remote = provider(() => {
        throw new Error("Unavailable tax settings");
      });
      const result = await Effect.runPromise(
        Effect.result(
          publishCatalog({
            jazz: store.jazz,
            app,
            stripe: remote.stripe,
            plans,
          }),
        ),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).toMatchObject({ _tag: "StripeTaxSettingsError" });
      }
      expect(await Effect.runPromise(store.db.all(app.synza_products))).toEqual([]);
    } finally {
      await store.close();
    }
  });

  // @lat: [[publishCatalog#Partial and unknown outcomes]]
  it("retains an accepted ready version while recovering only the successor Price checkpoint", async () => {
    const store = await billingStore();
    try {
      const pricesByRequest = new Map<string, Record<string, unknown>>();
      const priceInputs = new Map<string, string>();
      let pendingPrice: Record<string, unknown> | undefined;
      const remote = provider((request) => {
        if (request.path === "/v1/products" && request.method === "POST") {
          return { id: "prod_test", active: true, livemode: false, name: "paid" };
        }
        if (request.path === "/v1/products/prod_test") {
          return { id: "prod_test", active: true, livemode: false, name: "paid" };
        }
        if (request.path === "/v1/prices" && request.method === "GET") {
          return { object: "list", data: [], has_more: false };
        }
        if (request.path === "/v1/prices" && request.method === "POST") {
          const requestId = request.requestId;
          if (!requestId) throw new Error("Price creation requires an idempotency key");
          const retained = pricesByRequest.get(requestId);
          if (retained) {
            if (retained.id === "price_1") return retained;
            throw new Error("Lost Price response");
          }
          const price = {
            id: `price_${pricesByRequest.size + 1}`,
            active: true,
            livemode: false,
            product: "prod_test",
            currency: "usd",
            type: "recurring",
            billing_scheme: "per_unit",
            custom_unit_amount: null,
            transform_quantity: null,
            unit_amount: Number(request.body.get("unit_amount")),
            tax_behavior: "exclusive",
            recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
            metadata: {
              synza_catalog_request: request.body.get("metadata[synza_catalog_request]"),
              synza_plan: request.body.get("metadata[synza_plan]"),
            },
          };
          pricesByRequest.set(requestId, price);
          priceInputs.set(requestId, request.body.toString());
          if (pricesByRequest.size === 1) return price;
          pendingPrice = price;
          throw new Error("Lost Price response");
        }
        if (request.path === "/v1/prices/price_2") return pendingPrice;
        throw new Error("Unexpected provider operation");
      });
      const options = {
        jazz: store.jazz,
        app,
        stripe: remote.stripe,
        plans,
        taxTreatment: "exclusive" as const,
      };
      await Effect.runPromise(publishCatalog(options));
      const [ready] = await Effect.runPromise(currentReadyVersions(store.db, app));
      expect(ready?.version).toBe(1n);
      const changed = {
        ...options,
        plans: [
          plan({
            id: "paid",
            includes: [],
            price: { amount: 24, interval: "month" },
          }),
        ],
      };
      expect((await Effect.runPromise(Effect.result(publishCatalog(changed))))._tag).toBe(
        "Failure",
      );
      const versions = await Effect.runPromise(store.db.all(app.synza_products));
      const successor = versions.find((version) => version.version === 2n)!;
      expect(successor.publishedAt).toBeNull();
      const [mapping] = await Effect.runPromise(
        store.db.all(app.synza_stripe_product.where({ planVersionId: successor.id })),
      );
      expect(mapping?.stripeProductId).toBe("prod_test");
      expect(mapping?.pendingPhase).toBe("price");
      const priceRequests = remote.requests.filter(
        (request) => request.method === "POST" && request.path === "/v1/prices",
      );
      expect(new Set(priceRequests.map((request) => request.requestId))).toEqual(
        new Set(pricesByRequest.keys()),
      );
      for (const request of priceRequests) {
        expect(request.body.toString()).toBe(priceInputs.get(request.requestId!));
      }
      expect(pricesByRequest.has(`${mapping!.publicationClaim}:price`)).toBe(true);
      await Effect.runPromise(Effect.result(publishCatalog(changed)));
      expect(pricesByRequest.size).toBe(2);
      expect(
        remote.requests.filter(
          (request) => request.method === "POST" && request.path === "/v1/prices",
        ),
      ).toEqual(priceRequests);
      await Effect.runPromise(
        reconcileCatalogRequest({
          jazz: store.jazz,
          app,
          stripe: remote.stripe,
          planVersionId: successor.id,
          requestId: `${mapping!.publicationClaim}:price`,
          resourceId: "price_2",
        }),
      );
      const [checkpoint] = await Effect.runPromise(
        store.db.all(app.synza_stripe_product.where({ planVersionId: successor.id })),
      );
      expect(checkpoint?.stripePriceId).toBe("price_2");
      expect(checkpoint?.publicationClaim).toBeNull();
      expect(checkpoint?.mappingVerifiedAt).toBeNull();
      const [stillReady] = await Effect.runPromise(currentReadyVersions(store.db, app));
      expect(stillReady?.id).toBe(ready?.id);
      expect(pricesByRequest.size).toBe(2);
      expect(
        remote.requests.filter(
          (request) => request.method === "POST" && request.path === "/v1/prices",
        ),
      ).toEqual(priceRequests);
    } finally {
      await store.close();
    }
  });
});
