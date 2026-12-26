/* Resolve scaffold dependencies from workspace manifests before packing the CLI. */
import { NodeServices } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import stripe from "../stripe/package.json" with { type: "json" };
import synza from "../synza/package.json" with { type: "json" };

export const requirements = await Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* spawner.string(
    ChildProcess.make("pnpm", ["config", "get", "catalog", "--json"], {
      cwd: import.meta.dirname,
      stderr: "ignore",
    }),
  );
  const catalog = yield* Schema.decodeEffect(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
  )(output);
  const packages: Record<string, string> = { [synza.name]: synza.name, [stripe.name]: stripe.name };
  for (const [name, spec] of Object.entries({
    ...synza.peerDependencies,
    ...stripe.peerDependencies,
  })) {
    const version = spec === "catalog:" ? catalog[name] : spec;
    if (!version) return yield* Effect.fail(`Missing catalog entry for ${name}`);
    packages[name] = `${name}@${version}`;
  }
  return packages;
}).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
