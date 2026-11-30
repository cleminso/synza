import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";
import Stripe from "stripe";

import { plan } from "synza";

import { CatalogPublicationError } from "#catalog/publication.storage.ts";
import { publishCatalog } from "#catalog/publish.command.ts";

import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };

const declaration = plan({
  id: "paid",
  name: "Paid",
  price: { amount: 20, interval: "month" },
  includes: [],
});

const openStore = Effect.fnUntraced(function* () {
  const jazz = yield* Effect.acquireRelease(
    Effect.sync(() => createJazz({ app, permissions, store: memory() })),
    (value) => Effect.promise(() => value.close()),
  );
  yield* Effect.promise(() => jazz.ready());
  return { jazz, db: Jazz.fromDb(jazz.db) };
});

function response(data: unknown): Stripe.HttpClientResponse {
  return {
    getStatusCode: () => 200,
    getHeaders: () => ({}),
    getRawResponse: () => data,
    toJSON: async () => data,
    toStream: () => {
      throw new Error("Unexpected stream.");
    },
  };
}

function makeTransport() {
  const requests: Array<{ path: string; method: string }> = [];
  const product = { id: "prod_paid", active: true, name: "Paid", livemode: false };
  const price = {
    id: "price_paid",
    active: true,
    livemode: false,
    product: product.id,
    currency: "usd",
    type: "recurring",
    billing_scheme: "per_unit",
    custom_unit_amount: null,
    transform_quantity: null,
    unit_amount: 2000,
    unit_amount_decimal: "2000",
    recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
    tax_behavior: "exclusive",
  };
  const transport = {
    requests,
    price,
    pages: undefined as unknown[][] | undefined,
    httpClient: {
      getClientName: () => "catalog-local",
      makeRequest: async (
        _host,
        _port,
        path,
        method,
        _headers,
        body,
      ): Promise<Stripe.HttpClientResponse> => {
        requests.push({ path, method });
        const url = new URL(path, "https://stripe.invalid");
        if (url.pathname === "/v1/account") return response({ id: "acct_local" });
        if (url.pathname === "/v1/balance") return response({ livemode: false });
        if (url.pathname.startsWith("/v1/products")) {
          if (method === "POST") assert.strictEqual(new URLSearchParams(body).get("name"), "Paid");
          return response({ ...product });
        }
        if (url.pathname === "/v1/prices" && method === "GET") {
          const index = url.searchParams.has("starting_after") ? 1 : 0;
          const pages = transport.pages ?? [[]];
          return response({
            object: "list",
            data: pages[index] ?? [],
            has_more: index < pages.length - 1,
            url: "/v1/prices",
          });
        }
        if (url.pathname.startsWith("/v1/prices")) return response({ ...price });
        throw new Error(`Unexpected request: ${method} ${path}`);
      },
    } satisfies Stripe.HttpClient,
  };
  return transport;
}

// @lat: [[stripe#Catalog publication]]
it.effect("reuses a matching Price from a later native SDK page", () =>
  Effect.gen(function* () {
    const { jazz, db } = yield* openStore();
    const transport = makeTransport();
    transport.pages = [
      [{ ...transport.price, id: "price_wrong", unit_amount: 1, unit_amount_decimal: "1" }],
      [transport.price],
    ];
    const stripe = new Stripe("unused-local-key", { httpClient: transport.httpClient });
    const [version] = yield* publishCatalog({
      jazz,
      app,
      stripe,
      plans: [declaration],
      taxTreatment: "exclusive",
    });
    const mappings = yield* db.all(app.synza_stripe_product.where({ planVersionId: version!.id }));
    assert.lengthOf(mappings, 1);
    assert.strictEqual(mappings[0]!.stripePriceId, "price_paid");
    assert.deepStrictEqual(
      transport.requests
        .filter((entry) => entry.method === "GET" && entry.path.startsWith("/v1/prices"))
        .map(({ path }) => {
          const parameters = new URL(path, "https://stripe.invalid").searchParams;
          return [parameters.get("product"), parameters.get("starting_after")];
        }),
      [
        ["prod_paid", null],
        ["prod_paid", "price_wrong"],
      ],
    );
    assert.isFalse(
      transport.requests.some((entry) => entry.method === "POST" && entry.path === "/v1/prices"),
    );
  }),
);

// @lat: [[stripe#Catalog publication]]
it.effect("duplicate Price evidence fails publication without creating a Price", () =>
  Effect.gen(function* () {
    const { jazz, db } = yield* openStore();
    const transport = makeTransport();
    transport.pages = [[transport.price], [transport.price]];
    const stripe = new Stripe("unused-local-key", { httpClient: transport.httpClient });
    const error = yield* Effect.flip(
      publishCatalog({ jazz, app, stripe, plans: [declaration], taxTreatment: "exclusive" }),
    );
    assert(error instanceof CatalogPublicationError);
    assert.strictEqual(error.code, "STRIPE_READ");
    assert.deepStrictEqual(
      transport.requests
        .filter((entry) => entry.method === "GET" && entry.path.startsWith("/v1/prices"))
        .map(({ path }) => {
          const parameters = new URL(path, "https://stripe.invalid").searchParams;
          return [parameters.get("product"), parameters.get("starting_after")];
        }),
      [
        ["prod_paid", null],
        ["prod_paid", "price_paid"],
      ],
    );
    assert.isFalse(
      transport.requests.some((entry) => entry.method === "POST" && entry.path === "/v1/prices"),
    );
    const [mapping] = yield* db.all(app.synza_stripe_product);
    assert.isNull(mapping!.stripePriceId);
    assert.isNull(mapping!.publicationClaim);
    assert.isNull((yield* db.all(app.synza_products))[0]!.publishedAt);
  }),
);
