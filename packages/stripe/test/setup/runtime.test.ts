import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Latch, Redacted, Tracer } from "effect";
import * as backend from "jazz-tools/backend";
import { vi } from "vitest";

import { createSynza } from "synza";
import type { BillingEvent, SynzaError, SynzaErrorCode } from "synza";
import { createSynza as createScopedSynza } from "synza/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { stripeProvider } from "#setup/provider.ts";

import { resolveOptions } from "../../../synza/src/setup/options.ts";
import { createRuntime } from "../../../synza/src/setup/runtime.ts";
import { stripeClient } from "../customer/client.ts";

vi.mock(import("jazz-tools/backend"), async (load) => {
  const backend = await load();
  return { ...backend, createJazz: vi.fn(backend.createJazz) };
});

const options = {
  plans: [],
  provider: stripeProvider({
    client: stripeClient(() => {
      throw new Error("Unexpected Stripe request");
    }),
    webhookSecret: "whsec_test",
    account: "acct_test",
    livemode: false,
  }),
};

function memory() {
  return backend.createJazz({ app, permissions, store: backend.memory() });
}

// @lat: [[boundaries#Failures and diagnostics]]
it.effect.each(["failure", "defect"])("keeps a private %s out of host traces", (mode) =>
  Effect.gen(function* () {
    const spans: Tracer.NativeSpan[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const marker = "private-billing-marker";
    const error = Object.assign(new Error(marker), { _tag: "StripeReadFailed" });
    const provider: typeof options.provider = {
      ...options.provider,
      connect(...args) {
        const operations = options.provider.connect(...args);
        return {
          ...operations,
          customer: {
            ...operations.customer,
            sync: () => (mode === "failure" ? Effect.fail(error) : Effect.die(error)),
          },
        };
      },
    };
    const billing = yield* createScopedSynza({ ...options, provider, storage: { type: "memory" } });
    const url = `https://${marker}.test`;
    const input = { customerId: "org", successUrl: url, cancelUrl: url };
    const calls: Array<[Effect.Effect<unknown, SynzaError>, SynzaErrorCode]> = [
      [
        billing.upsertCustomer({ id: "org", upsertProviderCustomer: true }),
        mode === "failure" ? "SERVICE_UNAVAILABLE" : "INTERNAL_ERROR",
      ],
      [billing.customerPortal({ customerId: "org", returnUrl: url }), "FORBIDDEN"],
      [billing.addPaymentMethod(input), "FORBIDDEN"],
      [billing.purchase({ ...input, planId: "pack" }), "FORBIDDEN"],
      [billing.subscribe({ ...input, planId: "go" }), "FORBIDDEN"],
    ];
    for (const [call, code] of calls) {
      const failure = yield* call.pipe(
        Effect.withSpan("host"),
        Effect.withTracer(tracer),
        Effect.flip,
      );
      assert.strictEqual(failure.code, code);
    }
    assert.lengthOf(
      spans.filter((span) => span.name === "host"),
      calls.length,
    );
    for (const { status } of spans) {
      assert.ok(status._tag === "Ended");
      if (status.exit._tag === "Success") continue;
      for (const exception of Cause.prettyErrors(status.exit.cause, {
        includeCauseInStack: true,
      })) {
        assert.notInclude(exception.message, marker);
        assert.notInclude(exception.stack ?? "", marker);
      }
    }
  }),
);

// @lat: [[storage#Database sharing and connections]]
it("keeps one SQLite owner until release and reopens the same Customer", async () => {
  const path = await mkdtemp(join(tmpdir(), "synza-"));
  const open = (directory: string) =>
    createSynza({ ...options, storage: { type: "sqlite", path: directory } });
  const first = open(path);
  const competing = open(`${path}/.`);
  const next = open(path);
  const afterDelete = open(path);
  try {
    await first.upsertCustomer({ id: "owner", name: "Retained" });
    await expect(competing.ready()).rejects.toMatchObject({ code: "CONFLICT" });
    await competing.close();
    expect(await first.getCustomer({ id: "owner" })).toMatchObject({ name: "Retained" });
    await first.close();
    expect(await next.getCustomer({ id: "owner" })).toMatchObject({ name: "Retained" });
    // @lat: [[customerLifecycle#Delete acceptance]]
    await next.deleteCustomer({ id: "owner" });
    await next.close();
    expect(await afterDelete.getCustomer({ id: "owner" })).toBeNull();
  } finally {
    await Promise.all([first.close(), competing.close(), next.close(), afterDelete.close()]);
    await rm(path, { recursive: true, force: true });
  }
});

// @lat: [[runtime#Runtime lifetime#Synza lifecycle]]
it("can close before loading the host and never starts afterwards", async () => {
  const load = vi.fn(async () => ({ jazz: memory(), app }));
  const billing = createSynza({ ...options, storage: { type: "host", load } });
  await billing.close();
  await expect(billing.ready()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  expect(load).not.toHaveBeenCalled();
});

// @lat: [[runtime#Runtime lifetime]]
it("shares a failed open and retries only Jazz readiness on a later call", async () => {
  const jazz = memory();
  // The host can inspect its store even while billing admission fails.
  await jazz.ready();
  const observer = await jazz.createClient();
  const customer = { id: "not-admitted" };
  const open = Latch.makeUnsafe();
  const started = Latch.makeUnsafe();
  const ready = vi.spyOn(jazz, "ready").mockImplementationOnce(async () => {
    started.openUnsafe();
    await Effect.runPromise(open.await);
    throw new Error("open failed");
  });
  const load = vi.fn(async () => ({ jazz, app }));
  const billing = createSynza({ ...options, storage: { type: "host", load } });
  try {
    const calls = Promise.allSettled([billing.ready(), billing.upsertCustomer(customer)]);
    await Effect.runPromise(started.await);
    open.openUnsafe();
    const failed = { status: "rejected", reason: { code: "SERVICE_UNAVAILABLE" } };
    expect(await calls).toMatchObject([failed, failed]);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(await observer.db.all(app.synza_customer)).toEqual([]);
    await billing.ready();
    expect(await billing.getCustomer(customer)).toBeNull();
    expect(ready).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(1);
    await billing.close();
    await jazz.ready();
  } finally {
    await jazz.close();
  }
});

// @lat: [[runtime#Runtime lifetime#Synza lifecycle]]
it("shares one billing client and leaves the host client usable across shutdown", async () => {
  const jazz = memory();
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    const host = await jazz.createClient();
    const open = vi.spyOn(jazz, "createClient");
    await Promise.all([billing.ready(), billing.upsertCustomer({ id: "org", name: "Billing" })]);
    const [row] = await host.db.all(app.synza_customer);
    expect(row.name).toBe("Billing");
    await host.db.update(app.synza_customer, row.id, { name: "Host" }).wait({ tier: "global" });
    expect(await billing.getCustomer({ id: "org" })).toMatchObject({ name: "Host" });
    expect(open).toHaveBeenCalledTimes(1);
    const client = await open.mock.results[0].value;
    await Promise.all([billing.close(), billing.close()]);
    expect(client.getSnapshot().status).toBe("closed");
    await jazz.ready();
    expect(await host.db.all(app.synza_customer)).toMatchObject([{ name: "Host" }]);
  } finally {
    await jazz.close();
  }
});

// @lat: [[runtime#Runtime lifetime#Synza lifecycle]]
it("releases a host billing client that finishes opening during shutdown", async () => {
  const jazz = memory();
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  const gate = Latch.makeUnsafe();
  const started = Latch.makeUnsafe();
  try {
    const client = await jazz.createClient();
    vi.spyOn(jazz, "createClient").mockImplementationOnce(async () => {
      started.openUnsafe();
      await Effect.runPromise(gate.await);
      return client;
    });
    const waiting = expect(billing.ready()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    await Effect.runPromise(started.await);
    const closing = billing.close();
    await expect(billing.ready()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    gate.openUnsafe();
    await Promise.all([closing, waiting]);
    expect(client.getSnapshot().status).toBe("closed");
    await jazz.ready();
  } finally {
    gate.openUnsafe();
    await jazz.close();
  }
});

// @lat: [[runtime#Runtime lifetime]]
it("does not retry a failed client open or close the host backend", async () => {
  const jazz = memory();
  const open = vi.spyOn(jazz, "createClient").mockRejectedValueOnce(new Error("client failed"));
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await expect(billing.ready()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    await expect(billing.ready()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    await billing.close();
    expect(open).toHaveBeenCalledTimes(1);
    await jazz.ready();
  } finally {
    await jazz.close();
  }
});

// @lat: [[runtime#Runtime lifetime#Synza lifecycle]]
it("reports billing client release failure once without closing the host", async () => {
  const jazz = memory();
  try {
    const client = await jazz.createClient();
    const close = vi.fn(async () => {
      await client.close();
      throw new Error("private");
    });
    vi.spyOn(jazz, "createClient").mockResolvedValueOnce(
      Object.create(client, { close: { value: close } }),
    );
    const billing = createSynza({
      ...options,
      storage: { type: "host", load: () => ({ jazz, app }) },
    });
    await billing.ready();
    await expect(billing.close()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    await expect(billing.close()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(close).toHaveBeenCalledTimes(1);
    await jazz.ready();
  } finally {
    await jazz.close();
  }
});

// @lat: [[storage#Database sharing and connections]]
it("keeps a SQLite target protected after failed managed shutdown", async () => {
  const path = await mkdtemp(join(tmpdir(), "synza-"));
  const storage = { type: "sqlite", path } as const;
  const jazz = backend.createJazz({
    app,
    permissions,
    store: backend.sqlite({ path, blobs: "sqlite" }),
  });
  vi.mocked(backend.createJazz).mockReturnValueOnce(jazz);
  const close = vi.spyOn(jazz, "close").mockRejectedValueOnce(new Error("private"));
  const first = createSynza({ ...options, storage });
  const next = createSynza({ ...options, storage });
  try {
    await first.ready();
    await expect(first.close()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    await expect(next.ready()).rejects.toMatchObject({ code: "CONFLICT" });
    await next.close();
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    close.mockRestore();
    await jazz.close();
    await rm(path, { recursive: true, force: true });
  }
});

// @lat: [[runtime#Runtime lifetime#Synza lifecycle]]
it("stops a pending host acquisition without waiting for the host promise", async () => {
  const started = Latch.makeUnsafe();
  const load = () => {
    started.openUnsafe();
    return new Promise<never>(() => {});
  };
  const billing = createSynza({ ...options, storage: { type: "host", load } });
  const waiting = expect(billing.ready()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  await Effect.runPromise(started.await);
  await billing.close();
  await waiting;
});

// @lat: [[runtime#Storage support and compatibility]]
it.each(["memory", "host"] as const)(
  "rejects a provider that joins Subscriptions to the wrong Customer column (%s)",
  async (mode) => {
    // Generated relation types identify the target table, not the source UUID column.
    const table = app.wasmSchema.synza_subscription;
    const original = table.relations;
    table.relations = {
      ...original,
      customer: { kind: "forward", table: "synza_customer", column: "planVersionId" },
    };
    const jazz = mode === "host" ? memory() : undefined;
    const billing = createSynza({
      ...options,
      storage: jazz ? { type: "host", load: () => ({ jazz, app }) } : { type: "memory" },
    });
    try {
      await expect(billing.ready()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    } finally {
      table.relations = original;
      await billing.close();
      await jazz?.close();
    }
  },
);

// @lat: [[runtime#Storage support and compatibility]]
it.each(["synza_customer", "synza_stripe_purchase"])(
  "rejects a missing %s permanently and leaves host Jazz open",
  async (table) => {
    const jazz = memory();
    const wasmSchema = { ...app.wasmSchema };
    delete wasmSchema[table];
    const load = vi.fn(async () => ({ jazz, app: { ...app, wasmSchema } }));
    const billing = createSynza({ ...options, storage: { type: "host", load } });
    try {
      await expect(billing.ready()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
      await expect(billing.ready()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
      expect(load).toHaveBeenCalledTimes(1);
      await billing.close();
      await jazz.ready();
    } finally {
      await jazz.close();
    }
  },
);

// @lat: [[runtime#Storage support and compatibility]]
it("rejects host bindings without required Subscription relationships before accepting calls", async () => {
  const jazz = memory();
  const wasmSchema = structuredClone(app.wasmSchema);
  const relations = wasmSchema.synza_subscription.relations;
  if (relations) delete relations.allocations;
  const load = () => ({ jazz, app: { ...app, wasmSchema } });
  const billing = createSynza({ ...options, storage: { type: "host", load } });
  try {
    await expect(billing.ready()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[runtime#Storage support and compatibility]]
it.each([
  { nullable: true, defaulted: false, compatible: true },
  { nullable: false, defaulted: true, compatible: true },
  { nullable: false, defaulted: false, compatible: false },
])(
  "checks extra billing columns with nullable=$nullable and defaulted=$defaulted",
  async ({ nullable, defaulted, compatible }) => {
    const jazz = memory();
    const wasmSchema = structuredClone(app.wasmSchema);
    wasmSchema.synza_customer.columns.push({
      name: "hostNote",
      column_type: { type: "Text" },
      nullable,
      default: defaulted ? { type: "Text", value: "" } : undefined,
    });
    const load = () => ({ jazz, app: { ...app, wasmSchema } });
    const billing = createSynza({ ...options, storage: { type: "host", load } });
    try {
      if (compatible) await billing.ready();
      else await expect(billing.ready()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    } finally {
      await billing.close();
      await jazz.close();
    }
  },
);

// @lat: [[runtime#Runtime lifetime]]
it.effect("retries readiness on the same managed Jazz instance and releases it once", () =>
  Effect.gen(function* () {
    const jazz = memory();
    const ready = vi.spyOn(jazz, "ready").mockRejectedValueOnce(new Error("open failed"));
    const close = vi.spyOn(jazz, "close");
    const create = vi.mocked(backend.createJazz).mockClear().mockReturnValueOnce(jazz);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const billing = yield* createScopedSynza({ ...options, storage: { type: "memory" } });
        const error = yield* Effect.flip(billing.ready());
        assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
        assert.lengthOf(ready.mock.calls, 1);
        yield* billing.ready();
        assert.lengthOf(ready.mock.calls, 2);
        assert.lengthOf(create.mock.calls, 1);
        assert.isEmpty(close.mock.calls);
      }),
    );
    assert.lengthOf(close.mock.calls, 1);
  }),
);

// @lat: [[runtime#Runtime lifetime#Synza lifecycle]]
it.effect("releases managed Jazz on scope exit without retrying a failed open", () =>
  Effect.gen(function* () {
    const jazz = memory();
    const cause = new Error("open failed");
    const ready = vi.spyOn(jazz, "ready").mockRejectedValueOnce(cause);
    const close = vi.spyOn(jazz, "close");
    vi.mocked(backend.createJazz).mockReturnValueOnce(jazz);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const billing = yield* createScopedSynza({ ...options, storage: { type: "memory" } });
        // @lat: [[boundaries#Failures and diagnostics]]
        const error = yield* Effect.flip(billing.ready());
        assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
        if (!Redacted.isRedacted(error.cause)) throw new Error("Expected a private cause");
        assert.strictEqual(Redacted.value(error.cause), cause);
        assert.isEmpty(close.mock.calls);
      }),
    );
    assert.lengthOf(ready.mock.calls, 1);
    assert.lengthOf(close.mock.calls, 1);
  }),
);

// @lat: [[runtime#Runtime lifetime#Synza lifecycle]]
it("shares a failed managed release across concurrent and repeated closes", async () => {
  const jazz = memory();
  const close = vi.spyOn(jazz, "close").mockRejectedValueOnce(new Error("private"));
  vi.mocked(backend.createJazz).mockReturnValueOnce(jazz);
  try {
    const billing = createSynza({ ...options, storage: { type: "memory" } });
    await billing.ready();
    const failed = { status: "rejected", reason: { code: "INTERNAL_ERROR" } };
    expect(await Promise.allSettled([billing.close(), billing.close()])).toMatchObject([
      failed,
      failed,
    ]);
    await expect(billing.close()).rejects.toMatchObject(failed.reason);
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    close.mockRestore();
    await jazz.close();
  }
});

// @lat: [[runtime#Runtime lifetime#Synza lifecycle]]
it.effect("interrupting a public readiness waiter does not cancel shared startup", () =>
  Effect.gen(function* () {
    const jazz = yield* Effect.acquireRelease(Effect.sync(memory), (jazz) =>
      Effect.promise(() => jazz.close()),
    );
    const started = yield* Latch.make();
    const gate = yield* Latch.make();
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const load = vi.fn(async () => {
      started.openUnsafe();
      await runPromise(gate.await);
      return { jazz, app };
    });
    const billing = yield* createScopedSynza({ ...options, storage: { type: "host", load } });
    const waiter = yield* Effect.forkChild(billing.ready());
    yield* started.await;
    const command = yield* Effect.forkChild(billing.upsertCustomer({ id: "org" }), {
      startImmediately: true,
    });
    yield* Fiber.interrupt(waiter);
    const exit = yield* Fiber.await(waiter);
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.isUndefined(command.pollUnsafe());
    yield* gate.open;
    assert.strictEqual((yield* Fiber.join(command)).id, "org");
    assert.lengthOf(load.mock.calls, 1);
  }),
);

// @lat: [[runtime#Runtime lifetime#Synza lifecycle]]
// @lat: [[webhook#Handler execution]]
it.effect(
  "caller interruption releases shutdown without undoing creation or retrying its handler",
  () =>
    Effect.gen(function* () {
      const jazz = yield* Effect.acquireRelease(Effect.sync(memory), (jazz) =>
        Effect.promise(() => jazz.close()),
      );
      const host = yield* Effect.promise(() => jazz.createClient());
      const entered = yield* Latch.make();
      const gate = yield* Latch.make();
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
      const named = vi.fn(() => {
        entered.openUnsafe();
        return runPromise(gate.await);
      });
      const wildcard: string[] = [];
      const config = {
        ...options,
        storage: { type: "host" as const, load: () => ({ jazz, app }) },
        on: {
          "customer.created": named,
          "*": ({ event }: { event: BillingEvent }) => {
            wildcard.push(event.name);
          },
        },
      };
      const billing = yield* createScopedSynza(config);
      const worker = yield* Effect.forkChild(billing.upsertCustomer({ id: "org" }));
      yield* entered.await;
      const creations = app.synza_activity_log.where({ kind: "customer.created" });
      const before = yield* Effect.promise(() => host.db.all(creations));
      assert.lengthOf(before, 1);
      const closing = yield* Effect.forkChild(billing.close(), { startImmediately: true });
      assert.strictEqual((yield* Effect.flip(billing.ready())).code, "SERVICE_UNAVAILABLE");
      assert.isUndefined(closing.pollUnsafe());
      yield* Fiber.interrupt(worker);
      const exit = yield* Fiber.await(worker);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      yield* Fiber.join(closing);
      yield* gate.open;
      const reopened = yield* createScopedSynza(config);
      assert.strictEqual((yield* reopened.getCustomer({ id: "org" }))?.id, "org");
      yield* reopened.upsertCustomer({ id: "org" });
      assert.deepStrictEqual(yield* Effect.promise(() => host.db.all(creations)), before);
      assert.lengthOf(named.mock.calls, 1);
      assert.notInclude(wildcard, "customer.created");
    }),
);

// @lat: [[runtime#Runtime lifetime#Synza lifecycle]]
it.effect("cancels one waiter and drains admitted work before shutdown", () =>
  Effect.gen(function* () {
    const jazz = yield* Effect.acquireRelease(Effect.sync(memory), (jazz) =>
      Effect.promise(() => jazz.close()),
    );
    const started = yield* Latch.make();
    const gate = yield* Latch.make();
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const load = vi.fn(async () => {
      started.openUnsafe();
      await runPromise(gate.await);
      return { jazz, app };
    });
    const runtime = createRuntime(resolveOptions({ ...options, storage: { type: "host", load } }));
    const waiter = yield* Effect.forkChild(runtime.ready);
    yield* started.await;
    yield* Fiber.interrupt(waiter);
    const entered = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<number>();
    const active = yield* Effect.forkChild(
      runtime.run(() =>
        Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(finish)),
      ),
    );
    yield* gate.open;
    yield* Deferred.await(entered);
    assert.lengthOf(load.mock.calls, 1);
    const closing = yield* Effect.forkChild(runtime.close, { startImmediately: true });
    assert.strictEqual((yield* Effect.flip(runtime.ready)).code, "SERVICE_UNAVAILABLE");
    assert.isUndefined(closing.pollUnsafe());
    yield* Deferred.succeed(finish, 42);
    assert.strictEqual(yield* Fiber.join(active), 42);
    yield* Fiber.join(closing);
  }),
);
