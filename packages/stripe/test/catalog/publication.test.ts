import { randomUUID } from "node:crypto";

import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";
import Stripe from "stripe";
import { vi } from "vitest";

import { plan } from "synza";
import { retainCatalogVersions } from "synza/catalog";
import { SynzaError } from "synza/error";

import { previewCatalog } from "#catalog/preview.query.ts";
import {
  CatalogPublicationError,
  claimPublication,
  readPublicationAction,
} from "#catalog/publication.storage.ts";
import { publishCatalog } from "#catalog/publish.command.ts";
import { reconcileCatalogRequest } from "#catalog/reconcileRequest.command.ts";
import { stripe as stripePlugin } from "#setup/stripe.plugin.ts";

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
  const requests: Array<{ path: string; method: string; idempotencyKey: unknown }> = [];
  const product = {
    id: "prod_paid",
    active: true,
    name: "Paid",
    livemode: false,
    metadata: {} as Record<string, string>,
  };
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
    metadata: {} as Record<string, string>,
  };
  const transport = {
    requests,
    product,
    price,
    beforeResourceRead: undefined as (() => Promise<void>) | undefined,
    beforeWrite: undefined as (() => Promise<void>) | undefined,
    pages: undefined as unknown[][] | undefined,
    httpClient: {
      getClientName: () => "catalog-local",
      makeRequest: async (
        _host,
        _port,
        path,
        method,
        headers,
        body,
      ): Promise<Stripe.HttpClientResponse> => {
        requests.push({ path, method, idempotencyKey: headers["Idempotency-Key"] });
        if (method === "POST") await transport.beforeWrite?.();
        const url = new URL(path, "https://stripe.invalid");
        if (url.pathname === "/v1/account") return response({ id: "acct_local" });
        if (url.pathname === "/v1/balance") return response({ livemode: false });
        if (url.pathname === "/v1/tax/settings") {
          return response({ defaults: { tax_behavior: "inferred_by_currency" } });
        }
        if (url.pathname.startsWith("/v1/products")) {
          if (method === "GET") await transport.beforeResourceRead?.();
          if (method === "POST") {
            const params = new URLSearchParams(body);
            assert.strictEqual(params.get("name"), "Paid");
            product.name = params.get("name")!;
            product.metadata = {
              synza_catalog_request: params.get("metadata[synza_catalog_request]")!,
              synza_plan: params.get("metadata[synza_plan]")!,
            };
          }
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
        if (url.pathname.startsWith("/v1/prices")) {
          if (method === "GET") await transport.beforeResourceRead?.();
          if (method === "POST") {
            const params = new URLSearchParams(body);
            price.metadata = {
              synza_catalog_request: params.get("metadata[synza_catalog_request]")!,
              synza_plan: params.get("metadata[synza_plan]")!,
            };
          }
          return response({ ...price });
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      },
    } satisfies Stripe.HttpClient,
  };
  return transport;
}

// @lat: [[stripeExecution#Publication coordination]]
for (const productExists of [false, true]) {
  it.effect(
    `uses one claim-derived key per phase with Product ${productExists ? "update" : "create"}`,
    () =>
      Effect.gen(function* () {
        const { jazz, db } = yield* openStore();
        const transport = makeTransport();
        if (productExists) {
          const [version] = yield* retainCatalogVersions(db, app, {
            plans: [declaration],
            taxTreatment: "exclusive",
          });
          const now = new Date();
          yield* db.insert(app.synza_stripe_product, {
            planId: "paid",
            planVersionId: version!.id,
            stripeProductId: transport.product.id,
            publicationScope: "acct_local:false",
            recordedAt: now,
            updatedAt: now,
          });
          transport.product.name = "Old name";
        }
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        const claims: Array<string | null> = [];
        const phases: Array<string | null> = [];
        transport.beforeWrite = async () => {
          const [mapping] = await run(db.all(app.synza_stripe_product));
          claims.push(mapping!.publicationClaim);
          phases.push(mapping!.pendingPhase);
          if (mapping!.pendingPhase === "price") {
            assert.strictEqual(mapping!.stripeProductId, transport.product.id);
            assert.isNull(mapping!.stripePriceId);
          }
        };
        const stripe = new Stripe("unused-local-key", { httpClient: transport.httpClient });
        yield* publishCatalog({
          jazz,
          app,
          stripe,
          plans: [declaration],
          taxTreatment: "exclusive",
        });
        const writes = transport.requests.filter(({ method }) => method === "POST");
        assert.lengthOf(writes, 2);
        const claim = claims[0]!;
        assert.deepStrictEqual(claims, [claim, claim]);
        assert.deepStrictEqual(phases, ["product", "price"]);
        assert.strictEqual(transport.product.metadata.synza_catalog_request, `${claim}:product`);
        assert.strictEqual(transport.price.metadata.synza_catalog_request, `${claim}:price`);
        assert.deepStrictEqual(
          writes.map(({ idempotencyKey }) => idempotencyKey),
          [`${claim}:product`, `${claim}:price`],
        );
        assert.isAtMost(transport.product.metadata.synza_catalog_request!.length, 255);
        assert.isAtMost(transport.price.metadata.synza_catalog_request!.length, 255);
        assert.deepStrictEqual(
          writes.map(({ path }) => path),
          [productExists ? "/v1/products/prod_paid" : "/v1/products", "/v1/prices"],
        );
        // @lat: [[stripeExecution#Completion and recovery#Catalog recovery limits]]
        const [stored] = yield* db.all(app.synza_stripe_product);
        assert.isNull(stored!.publicationClaim);
        assert.strictEqual(stored!.stripeProductId, "prod_paid");
        assert.strictEqual(stored!.stripePriceId, "price_paid");
        assert.isUndefined(readPublicationAction(stored!));
        assert.notProperty(stored!, "retainedRequests");
      }),
  );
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
    const [stored] = yield* Effect.promise(() => jazz.db.all(app.synza_stripe_product));
    assert.isUndefined(readPublicationAction(stored!));
    assert.notProperty(stored!, "retainedRequests");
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

for (const kind of ["product", "price"] as const) {
  // @lat: [[stripeExecution#Completion and recovery#Catalog recovery limits]]
  it.effect(`retains unresolved ${kind} parameters until operator verification`, () =>
    Effect.gen(function* () {
      const { jazz } = yield* openStore();
      const transport = makeTransport();
      const resource = transport[kind];
      resource.active = false;
      const stripe = new Stripe("unused-local-key", {
        httpClient: transport.httpClient,
        maxNetworkRetries: 0,
      });
      const error = yield* Effect.flip(
        publishCatalog({ jazz, app, stripe, plans: [declaration], taxTreatment: "exclusive" }),
      );
      assert(error instanceof CatalogPublicationError);
      assert.strictEqual(error.code, "INVALID_EVIDENCE");
      const [before] = yield* Effect.promise(() => jazz.db.all(app.synza_stripe_product));
      const step = readPublicationAction(before!)!;
      assert.notProperty(step, "outcome");
      assert.strictEqual(step.phase, kind);
      assert.strictEqual(step.requestId, `${before!.publicationClaim}:${kind}`);
      assert.isNull(kind === "product" ? before!.stripeProductId : before!.stripePriceId);
      assert.strictEqual(step.productName, kind === "product" ? "Paid" : null);
      assert.notProperty(step, "firstAttemptAt");
      assert.notProperty(step, "senderFinishedAt");
      assert.notProperty(before!, "retainedRequests");
      assert.isString(before!.publicationClaim);
      const requestCount = transport.requests.length;
      resource.active = true;
      yield* reconcileCatalogRequest({
        jazz,
        app,
        stripe,
        planVersionId: before!.planVersionId!,
        requestId: step!.requestId,
        resourceId: resource.id,
      });
      const [after] = yield* Effect.promise(() => jazz.db.all(app.synza_stripe_product));
      assert.isNull(after!.publicationClaim);
      assert.isUndefined(readPublicationAction(after!));
      assert.strictEqual(
        kind === "product" ? after!.stripeProductId : after!.stripePriceId,
        resource.id,
      );
      const [version] = yield* Effect.promise(() => jazz.db.all(app.synza_products));
      assert.isNull(version!.publishedAt);
      assert.isTrue(transport.requests.slice(requestCount).every(({ method }) => method === "GET"));
    }),
  );
}

// @lat: [[stripeExecution#Completion and recovery#Catalog recovery limits]]
for (const kind of ["product", "price"] as const) {
  for (const evidence of [
    "wrongRequest",
    "wrongPlan",
    "wrongTerms",
    "wrongInputRequest",
    "wrongScope",
    "changedClaim",
    "changedScope",
    "changedProduct",
  ] as const) {
    it.effect(`checks ${evidence} on original ${kind} minimal publication evidence`, () =>
      Effect.gen(function* () {
        const { jazz, db } = yield* openStore();
        const [version] = yield* retainCatalogVersions(db, app, {
          plans: [declaration],
          taxTreatment: "exclusive",
        });
        const transport = makeTransport();
        const claim = randomUUID();
        const requestId = `${claim}:${kind}`;
        transport[kind].metadata = { synza_catalog_request: requestId, synza_plan: "paid" };
        const now = new Date();
        const mapping = yield* db.insert(app.synza_stripe_product, {
          planId: "paid",
          planVersionId: version!.id,
          publicationClaim: claim,
          publicationScope: "acct_local:false",
          stripeProductId: kind === "price" ? transport.product.id : null,
          pendingPhase: kind,
          pendingProductName: kind === "product" ? "Paid" : null,
          recordedAt: now,
          updatedAt: now,
        });
        if (evidence === "wrongRequest")
          transport[kind].metadata.synza_catalog_request = randomUUID();
        if (evidence === "wrongPlan") transport[kind].metadata.synza_plan = "another-plan";
        if (evidence === "wrongTerms") {
          if (kind === "product") transport.product.name = "Another name";
          else transport.price.unit_amount = 3000;
        }
        if (evidence === "wrongScope") {
          yield* db.update(app.synza_stripe_product, mapping.id, {
            publicationScope: "acct_other:false",
          });
        }
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        const concurrentUpdate =
          evidence === "changedClaim"
            ? { publicationClaim: randomUUID() }
            : evidence === "changedScope"
              ? { publicationScope: "acct_other:false" }
              : evidence === "changedProduct"
                ? { stripeProductId: "prod_other" }
                : {};
        const [beforeReconcile] = yield* db.all(app.synza_stripe_product.where({ id: mapping.id }));
        const versionsBeforeReconcile = yield* db.all(app.synza_products);
        if (evidence.startsWith("changed")) {
          transport.beforeResourceRead = async () => {
            await run(db.update(app.synza_stripe_product, mapping.id, concurrentUpdate));
          };
        }
        const stripe = new Stripe("unused-local-key", { httpClient: transport.httpClient });
        const reconcile = reconcileCatalogRequest({
          jazz,
          app,
          stripe,
          planVersionId: version!.id,
          requestId: evidence === "wrongInputRequest" ? `${randomUUID()}:${kind}` : requestId,
          resourceId: transport[kind].id,
        });
        const error = yield* Effect.flip(reconcile);
        assert(error instanceof CatalogPublicationError);
        assert.strictEqual(
          error.code,
          evidence === "wrongRequest" || evidence === "wrongPlan" || evidence === "wrongTerms"
            ? "INVALID_EVIDENCE"
            : "BLOCKED",
        );
        assert.deepStrictEqual(yield* db.all(app.synza_stripe_product), [
          { ...beforeReconcile, ...concurrentUpdate },
        ]);
        assert.deepStrictEqual(yield* db.all(app.synza_products), versionsBeforeReconcile);
        assert.isTrue(transport.requests.every(({ method }) => method === "GET"));
      }),
    );
  }
}

// @lat: [[stripe#Remote execution and local acceptance]]
it.effect("blocks catalog sending when action persistence exhausts the original cutoff", () =>
  Effect.gen(function* () {
    const { jazz, db } = yield* openStore();
    const transport = makeTransport();
    const stripe = new Stripe("unused-local-key", { httpClient: transport.httpClient });
    const fromDb = Jazz.fromDb;
    let retained: typeof app.synza_stripe_product._rowType | undefined;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi.spyOn(Jazz, "fromDb").mockImplementation((nativeDb) => {
          const executionDb = fromDb(nativeDb);
          return {
            ...executionDb,
            serializableTransaction: (body) =>
              executionDb.serializableTransaction(body).pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    const [mapping] = yield* db.all(app.synza_stripe_product);
                    if (!retained && mapping?.pendingPhase) {
                      retained = mapping;
                      yield* TestClock.adjust("24 hours");
                    }
                  }),
                ),
              ),
          };
        }),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    const error = yield* Effect.flip(
      publishCatalog({ jazz, app, stripe, plans: [declaration], taxTreatment: "exclusive" }),
    );
    assert(error instanceof CatalogPublicationError);
    assert.strictEqual(error.code, "BLOCKED");
    assert.strictEqual(
      error.message,
      "Stripe request is outside its original retry window. Reconcile before publishing again.",
    );
    assert.isDefined(retained);
    assert.isString(retained!.publicationClaim);
    assert.strictEqual(retained!.pendingPhase, "product");
    assert.strictEqual(retained!.pendingProductName, "Paid");
    assert.isNull(retained!.stripeProductId);
    assert.isNull(retained!.stripePriceId);
    assert.isNull(retained!.mappingVerifiedAt);
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_product), [retained]);
    assert.isNull((yield* db.all(app.synza_products))[0]!.publishedAt);
    assert.isTrue(transport.requests.every(({ method }) => method === "GET"));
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
    const preview = yield* previewCatalog({
      jazz,
      app,
      stripe,
      plans: [declaration],
      taxTreatment: "exclusive",
    });
    assert.deepStrictEqual(preview.plans, [
      { planId: "paid", version: 1n, change: "keep", publication: "incomplete" },
    ]);
  }),
);

it.effect("previews an empty catalog without local or provider writes", () =>
  Effect.gen(function* () {
    const { jazz, db } = yield* openStore();
    const transport = makeTransport();
    const stripe = new Stripe("unused-local-key", { httpClient: transport.httpClient });
    assert.deepStrictEqual(yield* previewCatalog({ jazz, app, stripe, plans: [] }), {
      currency: "usd",
      taxTreatment: null,
      destination: null,
      plans: [],
    });
    assert.deepStrictEqual(yield* db.all(app.synza_products), []);
    assert.deepStrictEqual(yield* db.all(app.synza_features), []);
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_product), []);
    assert.deepStrictEqual(transport.requests, []);
  }),
);

it.effect("returns configured currency and resolved tax treatment without retaining terms", () =>
  Effect.gen(function* () {
    const { jazz, db } = yield* openStore();
    const transport = makeTransport();
    const stripe = new Stripe("unused-local-key", { httpClient: transport.httpClient });
    const preview = yield* previewCatalog({
      jazz,
      app,
      stripe,
      plans: [declaration],
      currency: "eur",
    });
    assert.strictEqual(preview.currency, "eur");
    assert.strictEqual(preview.taxTreatment, "inclusive");
    assert.deepStrictEqual(yield* db.all(app.synza_products), []);
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_product), []);
    assert.isFalse(transport.requests.some(({ method }) => method !== "GET"));
    const free = yield* previewCatalog({ jazz, app, stripe, plans: [], currency: "eur" });
    assert.strictEqual(free.currency, "eur");
    assert.isNull(free.taxTreatment);
  }),
);

it.effect("keeps unchanged incomplete versions visible and requires exact accepted mapping", () =>
  Effect.gen(function* () {
    const { jazz, db } = yield* openStore();
    const transport = makeTransport();
    const stripe = new Stripe("unused-local-key", { httpClient: transport.httpClient });
    const options = { jazz, app, stripe, plans: [declaration], taxTreatment: "exclusive" as const };
    const fresh = yield* previewCatalog(options);
    assert.deepStrictEqual(fresh, {
      currency: "usd",
      taxTreatment: "exclusive",
      destination: { accountId: "acct_local", livemode: false },
      plans: [{ planId: "paid", version: 1n, change: "createVersion", publication: "incomplete" }],
    });
    assert.deepStrictEqual(yield* db.all(app.synza_products), []);
    const [version] = yield* retainCatalogVersions(db, app, options);
    const expected = {
      planId: "paid",
      version: 1n,
      change: "keep",
      publication: "incomplete",
    } as const;
    assert.deepStrictEqual((yield* previewCatalog(options)).plans, [expected]);
    const now = new Date();
    const mapping = yield* db.insert(app.synza_stripe_product, {
      planId: "paid",
      planVersionId: version!.id,
      stripeProductId: "prod_paid",
      stripePriceId: "price_paid",
      publicationScope: "acct_local:false",
      mappingVerifiedAt: now,
      recordedAt: now,
      updatedAt: now,
    });
    assert.deepStrictEqual((yield* previewCatalog(options)).plans, [expected]);
    yield* db.update(app.synza_products, version!.id, { publishedAt: now });
    assert.deepStrictEqual((yield* previewCatalog(options)).plans, [
      { ...expected, publication: "ready" },
    ]);
    const duplicate = yield* db.insert(app.synza_stripe_product, {
      planId: "another-plan",
      planVersionId: version!.id,
      stripeProductId: "prod_paid",
      stripePriceId: "price_paid",
      publicationScope: "acct_local:false",
      mappingVerifiedAt: now,
      recordedAt: now,
      updatedAt: now,
    });
    assert.strictEqual((yield* previewCatalog(options)).plans[0]!.publication, "blocked");
    yield* db.update(app.synza_stripe_product, duplicate.id, { planVersionId: randomUUID() });
    yield* db.update(app.synza_stripe_product, mapping.id, { mappingVerifiedAt: null });
    assert.deepStrictEqual((yield* previewCatalog(options)).plans, [expected]);
    yield* db.update(app.synza_stripe_product, mapping.id, {
      mappingVerifiedAt: now,
      planVersionId: randomUUID(),
    });
    assert.deepStrictEqual((yield* previewCatalog(options)).plans, [expected]);
    assert.isFalse(transport.requests.some(({ method }) => method !== "GET"));
    assert.isFalse(transport.requests.some(({ path }) => /products|prices/.test(path)));
  }),
);

it.effect("previews free readiness and paid renames without accepting local changes", () =>
  Effect.gen(function* () {
    const { jazz, db } = yield* openStore();
    const transport = makeTransport();
    const stripe = new Stripe("unused-local-key", { httpClient: transport.httpClient });
    const free = plan({ id: "free", includes: [] });
    const options = { jazz, app, stripe, plans: [free] };
    assert.deepStrictEqual((yield* previewCatalog(options)).plans, [
      { planId: "free", version: 1n, change: "createVersion", publication: "incomplete" },
    ]);
    yield* publishCatalog(options);
    assert.deepStrictEqual((yield* previewCatalog(options)).plans, [
      { planId: "free", version: 1n, change: "keep", publication: "ready" },
    ]);
    assert.deepStrictEqual(transport.requests, []);
    const [version] = yield* publishCatalog({
      ...options,
      plans: [declaration],
      taxTreatment: "exclusive",
    });
    const beforeProducts = yield* db.all(app.synza_products);
    const beforeMappings = yield* db.all(app.synza_stripe_product);
    transport.requests.length = 0;
    const renamed = plan({
      id: "paid",
      name: "Renamed",
      price: { amount: 20, interval: "month" },
      includes: [],
    });
    assert.deepStrictEqual(
      (yield* previewCatalog({ ...options, plans: [renamed], taxTreatment: "exclusive" })).plans,
      [{ planId: "paid", version: version!.version, change: "rename", publication: "ready" }],
    );
    assert.deepStrictEqual(yield* db.all(app.synza_products), beforeProducts);
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_product), beforeMappings);
    assert.isFalse(transport.requests.some(({ path }) => /products|prices/.test(path)));
    assert.isFalse(transport.requests.some(({ method }) => method !== "GET"));
  }),
);

it.effect(
  "blocks plan-wide active claims and conflicting retained mappings without changing state",
  () =>
    Effect.gen(function* () {
      const { jazz, db } = yield* openStore();
      const transport = makeTransport();
      const stripe = new Stripe("unused-local-key", { httpClient: transport.httpClient });
      const options = {
        jazz,
        app,
        stripe,
        plans: [declaration],
        taxTreatment: "exclusive" as const,
      };
      const [version] = yield* retainCatalogVersions(db, app, options);
      const now = new Date();
      const mapping = yield* db.insert(app.synza_stripe_product, {
        planId: "paid",
        planVersionId: version!.id,
        stripeProductId: "prod_paid",
        publicationScope: "acct_local:false",
        publicationClaim: randomUUID(),
        recordedAt: now,
        updatedAt: now,
      });
      const assertBlocked = Effect.fnUntraced(function* (code: string, message: string) {
        const before = yield* db.all(app.synza_stripe_product);
        const preview = yield* previewCatalog(options);
        assert.strictEqual(preview.plans[0]!.change, "keep");
        assert.strictEqual(preview.plans[0]!.publication, "blocked");
        assert.isString(preview.plans[0]!.reason);
        const claimError = yield* Effect.flip(
          claimPublication(db, app, version!, "acct_local:false", randomUUID()),
        );
        assert(claimError instanceof CatalogPublicationError);
        assert.strictEqual(claimError.code, code);
        assert.strictEqual(claimError.message, message);
        assert.strictEqual(preview.plans[0]!.reason, claimError.message);
        assert.deepStrictEqual(yield* db.all(app.synza_stripe_product), before);
        assert.isNull((yield* db.all(app.synza_products))[0]!.publishedAt);
      });
      yield* assertBlocked("BLOCKED", 'Publication for "paid" is active or needs reconciliation.');
      const changed = plan({ id: "paid", price: { amount: 30, interval: "month" }, includes: [] });
      assert.strictEqual(
        (yield* previewCatalog({ ...options, plans: [changed] })).plans[0]!.publication,
        "blocked",
      );
      yield* db.update(app.synza_stripe_product, mapping.id, {
        publicationClaim: null,
        publicationScope: "acct_other:test",
        planId: "unrelated",
      });
      yield* assertBlocked("CONFLICT", "The billing store is bound to another Stripe destination.");
      yield* db.update(app.synza_stripe_product, mapping.id, {
        publicationScope: "acct_local:false",
        planId: "paid",
      });
      const duplicate = yield* db.insert(app.synza_stripe_product, {
        planId: "paid",
        planVersionId: version!.id,
        stripeProductId: "prod_other",
        publicationScope: "acct_local:false",
        recordedAt: now,
        updatedAt: now,
      });
      yield* assertBlocked("CONFLICT", "The Plan version has duplicate Stripe mappings.");
      yield* db.update(app.synza_stripe_product, duplicate.id, { planVersionId: randomUUID() });
      yield* assertBlocked("CONFLICT", "The Plan has conflicting Stripe Product mappings.");
      assert.isFalse(transport.requests.some(({ method }) => method !== "GET"));
    }),
);

// @lat: [[stripeExecution#Publication coordination]]
it.effect("revalidates a stale capability preview before sending provider catalog writes", () =>
  Effect.gen(function* () {
    const { jazz, db } = yield* openStore();
    const [version] = yield* retainCatalogVersions(db, app, {
      plans: [declaration],
      taxTreatment: "exclusive",
    });
    const transport = makeTransport();
    const plugin = stripePlugin({
      apiKey: "unused-local-key",
      signingSecret: "unused-local-secret",
      stripeConfig: { httpClient: transport.httpClient },
    });
    const operations = yield* plugin.payment!.catalog!({ jazz, app, plans: [declaration] });
    assert.deepStrictEqual((yield* operations.preview).plans, [
      { planId: "paid", version: 1n, change: "keep", publication: "incomplete" },
    ]);

    const concurrentClaim = randomUUID();
    yield* claimPublication(db, app, version!, "acct_local:false", concurrentClaim);
    const claimedMappings = yield* db.all(app.synza_stripe_product);
    assert.strictEqual(claimedMappings[0]!.publicationClaim, concurrentClaim);

    const error = yield* Effect.flip(operations.publish);
    assert(error instanceof SynzaError);
    assert.strictEqual(error.code, "BLOCKED");
    assert.strictEqual(error.message, 'Publication for "paid" is active or needs reconciliation.');
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_product), claimedMappings);
    assert.isNull((yield* db.all(app.synza_products))[0]!.publishedAt);
    assert.isFalse(
      transport.requests.some(
        ({ path, method }) => method === "POST" && /\/v1\/(?:products|prices)/.test(path),
      ),
    );
  }),
);

it.effect(
  "exposes catalog without starting the billing processor and sanitizes provider errors",
  () =>
    Effect.gen(function* () {
      const { jazz, db } = yield* openStore();
      const transport = makeTransport();
      const plugin = stripePlugin({
        apiKey: "unused-local-key",
        signingSecret: "unused-local-secret",
        stripeConfig: { httpClient: transport.httpClient },
      });
      assert.isFunction(plugin.payment?.catalog);
      const catalog = yield* plugin.payment!.catalog!({ jazz, app, plans: [] });
      assert.deepStrictEqual(transport.requests, []);
      assert.deepStrictEqual(yield* catalog.preview, {
        currency: "usd",
        taxTreatment: null,
        destination: null,
        plans: [],
      });
      assert.deepStrictEqual(yield* catalog.publish, []);
      assert.deepStrictEqual(yield* db.all(app.synza_stripe_product), []);
      const paidCatalog = yield* plugin.payment!.catalog!({ jazz, app, plans: [declaration] });
      assert.deepStrictEqual(transport.requests, []);
      assert.deepStrictEqual((yield* paidCatalog.preview).plans, [
        { planId: "paid", version: 1n, change: "createVersion", publication: "incomplete" },
      ]);
      assert.isTrue(transport.requests.some(({ path }) => path === "/v1/tax/settings"));
      assert.isFalse(transport.requests.some(({ method }) => method !== "GET"));
      assert.deepStrictEqual(yield* db.all(app.synza_products), []);
      const broken = stripePlugin({
        apiKey: "unused-local-key",
        signingSecret: "unused-local-secret",
        stripeConfig: {
          maxNetworkRetries: 0,
          httpClient: {
            getClientName: () => "broken-local",
            makeRequest: async () => {
              throw new Error("secret-provider-details");
            },
          },
        },
      });
      const paid = yield* broken.payment!.catalog!({ jazz, app, plans: [declaration] });
      const error = yield* Effect.flip(paid.preview);
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "STRIPE_READ");
      assert.isFalse(JSON.stringify(error).includes("secret-provider-details"));
      assert.isUndefined((error as Error).cause);
    }),
);
