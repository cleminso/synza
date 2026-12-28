import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Result } from "effect";
import { createJazz, memory } from "jazz-tools/backend";

import { plan } from "synza/catalog";
import { publishCatalog } from "synza/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { stripeProvider } from "#setup/provider.ts";

import { stripeClient } from "../customer/client.ts";

// @lat: [[boundaries#Failures and diagnostics]]
it.effect("does not report a provider validation defect as invalid input", () =>
  Effect.gen(function* () {
    const defect = new TypeError("provider defect");
    const provider = stripeProvider({
      client: stripeClient(() => {
        throw defect;
      }),
      webhookSecret: "whsec_test",
      account: "acct_test",
      livemode: false,
    });
    const options = {
      plans: [plan({ id: "pack", prices: [{ amount: 1 }] })],
      storage: { type: "memory" },
      provider: {
        ...provider,
        validatePrice() {
          throw defect;
        },
      },
    } as const;
    const exit = yield* Effect.exit(publishCatalog(options, () => Effect.succeed(true)));
    assert(Exit.isFailure(exit));
    assert.strictEqual(Result.getOrUndefined(Cause.findDefect(exit.cause)), defect);
  }),
);

// @lat: [[publishCatalog#Handle partial results and retry]]
it.live(
  "releases SQLite on provider failure and previews accepted work without more Stripe writes",
  () =>
    Effect.gen(function* () {
      const path = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "synza-publication-"))),
        (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
      );
      const requests: string[] = [];
      const options = {
        plans: [plan({ id: "pack", prices: [{ amount: 1 }] })],
        storage: { type: "sqlite", path },
        provider: stripeProvider({
          client: stripeClient((method, route) => {
            requests.push(`${method} ${route}`);
            return Response.json(
              { error: { type: "invalid_request_error", message: "denied" } },
              { status: 400 },
            );
          }),
          webhookSecret: "whsec_test",
          account: "acct_test",
          livemode: false,
        }),
      } as const;
      const initial = yield* publishCatalog(options, () => Effect.succeed(false));
      assert.strictEqual(initial.preview.plans[0].action, "create");
      assert.isEmpty(requests);
      const error = yield* Effect.flip(publishCatalog(options, () => Effect.succeed(true)));
      assert.strictEqual(error.code, "INVALID_INPUT");
      const retry = yield* publishCatalog(options, () => Effect.succeed(false));
      assert.strictEqual(retry.preview.plans[0].action, "sync");
      assert.strictEqual(retry.preview.plans[0].version, 1n);
      assert.deepStrictEqual(requests, ["POST /v1/products"]);
    }),
);

// @lat: [[runtime#Integration configuration and lifecycle#Catalog publication configuration]]
it.effect("keeps supplied Jazz open across cancellation, interruption and publication", () =>
  Effect.gen(function* () {
    const jazz = yield* Effect.acquireRelease(
      Effect.sync(() => createJazz({ app, permissions, store: memory() })),
      (backend) => Effect.promise(() => backend.close()),
    );
    const options = {
      plans: [plan({ id: "free" })],
      storage: { type: "host", load: () => ({ jazz, app }) },
      provider: stripeProvider({
        client: stripeClient(() => {
          throw new Error("No Stripe calls for Free");
        }),
        webhookSecret: "whsec_test",
        account: "acct_test",
        livemode: false,
      }),
    } as const;
    const paused = yield* Deferred.make<void>();
    const pending = yield* publishCatalog(options, () =>
      Deferred.succeed(paused, undefined).pipe(Effect.andThen(Effect.never)),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(paused);
    yield* Fiber.interrupt(pending);
    const preview = yield* publishCatalog(options, () => Effect.succeed(false));
    assert.strictEqual(preview.published, false);
    assert.strictEqual(preview.preview.plans[0].action, "create");
    const result = yield* publishCatalog(options, (view) => Effect.succeed(view.hasChanges));
    assert.strictEqual(result.published, true);
    const repeat = yield* publishCatalog(options, () => Effect.succeed(false));
    assert.strictEqual(repeat.preview.plans[0].action, "unchanged");
  }),
);
