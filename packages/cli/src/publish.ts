import { resolve } from "node:path";

import { Console, Effect } from "effect";
import { Prompt, TerminalCapabilities } from "effect/cli";
import type { CreateJazzOptions } from "jazz-tools/backend";

import { SynzaError } from "synza/effect";
import { acquirePublicationStorage, type PublicationTarget } from "synza/plugin";

import { loadConfiguration } from "./configuration.ts";

// @lat: [[publishCatalog#Goal and invocation]]
export const publish = Effect.fn("synza.publish")(function* (options: {
  readonly config: string;
  readonly dryRun: boolean;
  readonly yes: boolean;
}) {
  // @effect-diagnostics-next-line unstableApiUsage:off Use the CLI's own tested prompt capability detection.
  const terminal = yield* TerminalCapabilities.TerminalCapabilities;
  if (!options.yes && !options.dryRun && !terminal.canPrompt) {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message:
          "Publication requires confirmation. Use --yes off-terminal or --dry-run to preview.",
      }),
    );
  }
  const loaded = yield* Effect.tryPromise({
    try: () => loadConfiguration(options.config),
    catch: (cause) =>
      new SynzaError({
        code: "INVALID_INPUT",
        message: cause instanceof Error ? cause.message : "Cannot load billing configuration.",
      }),
  });
  const { billingOptions, definition } = loaded;
  const catalog = definition.payment.catalog;
  if (!catalog) {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message: "The configured provider does not support catalog publication.",
      }),
    );
  }
  const raw = loaded.publicationTarget;
  if (raw === null || (typeof raw !== "function" && typeof raw !== "object")) {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message:
          "Config must export publicationTarget: a managed store or a lazy native Jazz configuration.",
      }),
    );
  }
  const input = raw as PublicationTarget;
  const target = yield* Effect.tryPromise({
    try: () => Promise.resolve(typeof input === "function" ? input() : input),
    catch: () =>
      new SynzaError({
        code: "INVALID_INPUT",
        message: "Cannot load publicationTarget. Check its lazy imports.",
      }),
  });
  if (!target || typeof target !== "object") {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message: "publicationTarget must supply store configuration, not a billing instance.",
      }),
    );
  }
  const store = "type" in target ? target : (target as CreateJazzOptions).store;
  if (!store || typeof store !== "object") {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message: "publicationTarget must supply native Jazz creation options.",
      }),
    );
  }
  const kind = "type" in store ? store.type : "kind" in store ? store.kind : undefined;
  const label =
    kind === "sqlite" && "path" in store && typeof store.path === "string"
      ? resolve(store.path)
      : kind === "sqlite" || kind === "remote" || kind === "memory"
        ? kind
        : "custom";
  yield* Console.log(`Storage: ${label}`);
  yield* Console.log("Jazz initialization can apply the app's generated schema and migrations.");
  const { jazz, app } = yield* acquirePublicationStorage(
    target,
    definition.tables,
    definition.payment,
  );
  const operations = yield* catalog({ jazz, app, plans: billingOptions.plans });
  const preview = yield* operations.preview;
  if (preview.destination) {
    yield* Console.log(
      `Stripe: ${preview.destination.accountId} (${preview.destination.livemode ? "live" : "test"})`,
    );
    yield* Console.log(`Tax: ${preview.taxTreatment}; currency: ${preview.currency.toUpperCase()}`);
  }
  for (const plan of preview.plans) {
    yield* Console.log(
      `${plan.planId} v${plan.version}: ${plan.change}, ${plan.publication}${plan.reason ? ` — ${plan.reason}` : ""}`,
    );
    const declaration = billingOptions.plans.find((item) => item.id === plan.planId);
    if (!declaration) continue;
    const price = declaration.price;
    yield* Console.log(
      price
        ? `  ${price.amountMinor / 100n}.${(price.amountMinor % 100n).toString().padStart(2, "0")} ${preview.currency.toUpperCase()}/${price.interval}`
        : "  Free",
    );
    yield* Console.log(
      `  name: ${JSON.stringify(declaration.name ?? declaration.id)}; group: ${declaration.group ?? "none"}; default: ${declaration.isDefault}`,
    );
    for (const feature of declaration.includes) {
      yield* Console.log(
        feature.kind === "boolean"
          ? `  ${feature.id}: enabled`
          : `  ${feature.id}: ${feature.limit} ${feature.unit}/${feature.reset}; replacement: ${feature.replacementPolicy}`,
      );
    }
  }
  if (options.dryRun) return;
  if (preview.plans.some((plan) => plan.publication === "blocked")) {
    return yield* Effect.fail(
      new SynzaError({
        code: "BLOCKED",
        message: "Catalog publication is blocked. Reconcile retained work before publishing.",
      }),
    );
  }
  // @effect-diagnostics-next-line unstableApiUsage:off Native default-no confirmation is covered by command checks.
  const confirmed = options.yes || (yield* Prompt.Confirm({ message: "Publish catalog?" }));
  if (!confirmed) {
    yield* Console.log("Publication cancelled.");
    return;
  }
  const versions = yield* operations.publish;
  yield* Console.log(
    `Published: ${versions.map((version) => `${version.planId} v${version.version}`).join(", ")}`,
  );
}, Effect.scoped);
