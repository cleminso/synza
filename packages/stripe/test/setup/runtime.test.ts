import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Latch, Redacted } from "effect";
import * as backend from "jazz-tools/backend";
import { vi } from "vitest";

import { stripe } from "@synza/stripe";
import { createSynza } from "synza";
import { createSynza as createScopedSynza } from "synza/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { resolveOptions } from "../../../synza/src/setup/options.ts";
import { createRuntime } from "../../../synza/src/setup/runtime.ts";
import { stripeClient } from "../customer/client.ts";

vi.mock(import("jazz-tools/backend"), async (load) => {
  const backend = await load();
  return { ...backend, createJazz: vi.fn(backend.createJazz) };
});

const options = {
  plans: [],
  provider: stripe({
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

// @lat: [[storage#Database sharing and connections]]
it("keeps one SQLite owner until release and reopens the same Customer", async () => {
  const path = await mkdtemp(join(tmpdir(), "synza-"));
  const open = (directory: string) =>
    createSynza({ ...options, storage: { type: "sqlite", path: directory } });
  const first = open(path);
  const competing = open(`${path}/.`);
  const next = open(path);
  try {
    await first.upsertCustomer({ id: "owner", name: "Retained" });
    await expect(competing.ready()).rejects.toMatchObject({ code: "CONFLICT" });
    await competing.close();
    expect(await first.getCustomer({ id: "owner" })).toMatchObject({ name: "Retained" });
    await first.close();
    expect(await next.getCustomer({ id: "owner" })).toMatchObject({ name: "Retained" });
  } finally {
    await Promise.all([first.close(), competing.close(), next.close()]);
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
    expect(await jazz.db.all(app.synza_customer)).toEqual([]);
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
