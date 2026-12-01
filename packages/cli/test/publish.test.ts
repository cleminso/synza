/** @effect-diagnostics unstableApiUsage:skip-file */
// Native terminal inputs exercise the actual CLI confirmation, not a prompt mock.
import { readFile, stat, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { Cause, Console, Effect, Exit, Fiber, Option, Queue, Terminal } from "effect";
import { Command, TerminalCapabilities } from "effect/cli";
import { describe, expect, it, vi } from "vitest";

import { command } from "#cli.ts";
import { generate } from "#generate.ts";
import { publish } from "#publish.ts";

import { createHostDirectory } from "./host.fixture.ts";

const stripeModule = createRequire(new URL("../../stripe/src/index.ts", import.meta.url)).resolve(
  "stripe",
);

async function paidHost(invalidPrice = false) {
  const host = await managedHost();
  const log = join(host.directory, "requests.json");
  const product = join(host.directory, "product.json");
  const failProductRead = join(host.directory, "failProductRead");
  await writeFile(
    host.config,
    `
    import { writeFileSync, readFileSync, existsSync } from "node:fs";
    import { feature, plan } from "synza";
    import { stripe } from "@synza/stripe";
    import Stripe from ${JSON.stringify(stripeModule)};
    const log = ${JSON.stringify(log)};
    const product = ${JSON.stringify(product)};
    const failProductRead = ${JSON.stringify(failProductRead)};
    const messages = feature({ id: "messages", kind: "metered", unit: "message" });
    const httpClient = {
      getClientName: () => "cli-test",
      async makeRequest(_host, _port, path, method, _headers, body) {
        const requests = existsSync(log) ? JSON.parse(readFileSync(log, "utf8")) : [];
        requests.push({ path, method }); writeFileSync(log, JSON.stringify(requests));
        const url = new URL(path, "https://stripe.invalid");
        let data;
        let status = 200;
        if (url.pathname === "/v1/account") data = { id: "acct_cli" };
        else if (url.pathname === "/v1/balance") data = { livemode: false };
        else if (url.pathname === "/v1/tax/settings")
          data = { defaults: { tax_behavior: "exclusive" } };
        else if (url.pathname.startsWith("/v1/products")) {
          if (method === "GET" && existsSync(failProductRead)) {
            status = 400;
            data = { error: { type: "invalid_request_error", message: "Product read failed" } };
          } else {
            data = method === "POST"
              ? { id: "prod_cli", active: true, name: new URLSearchParams(body).get("name"),
                  livemode: false }
              : JSON.parse(readFileSync(product, "utf8"));
            if (method === "POST") writeFileSync(product, JSON.stringify(data));
          }
        }
        else if (url.pathname === "/v1/prices" && method === "GET")
          data = { object: "list", data: [], has_more: false, url: "/v1/prices" };
        else if (url.pathname.startsWith("/v1/prices"))
          data = {
            id: "price_cli", active: true, livemode: false, product: "prod_cli",
            currency: "usd", type: "recurring", billing_scheme: "per_unit",
            custom_unit_amount: null, transform_quantity: null,
            unit_amount: ${invalidPrice ? 100 : 2000},
            unit_amount_decimal: ${JSON.stringify(invalidPrice ? "100" : "2000")},
            recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
            tax_behavior: "exclusive",
          };
        else throw new Error("Unexpected provider operation");
        return {
          getStatusCode: () => status, getHeaders: () => ({}),
          getRawResponse: () => data, toJSON: async () => data,
          toStream: () => { throw new Error("Unexpected stream"); },
        };
      },
    };
    export const billingOptions = {
      plans: [plan({ id: "paid", name: "Paid", price: { amount: 20, interval: "month" },
        includes: [messages({ limit: 5, reset: "month" })] })],
      plugins: [stripe({ apiKey: "sk_test_publish", signingSecret: "whsec_publish",
        stripeConfig: { httpClient } })],
    };
    export const publicationTarget = { type: "sqlite", path: ${JSON.stringify(host.database)}, blobs: "sqlite" };
  `,
  );
  return {
    ...host,
    product,
    failProductRead,
    requests: async () =>
      JSON.parse(await readFile(log, "utf8")) as { path: string; method: string }[],
  };
}

async function nativePaidHost(mode: "preview-failure" | "publish-failure" | "suspended-read") {
  const host = await paidHost(mode === "publish-failure");
  const closed = join(host.directory, "closed.txt");
  const entered = join(host.directory, "entered.txt");
  const pending = join(host.directory, "pending.txt");
  if (mode === "suspended-read") await writeFile(pending, "");
  const app = new URL("../../stripe/test/fixtures/generatedHost/jazz.generated.ts", import.meta.url)
    .href;
  const permissions = new URL(
    "../../stripe/test/fixtures/generatedHost/jazz.permissions.json",
    import.meta.url,
  ).href;
  let source = (await readFile(host.config, "utf8")).replace(
    /export const publicationTarget = .*;/,
    `export async function publicationTarget() {
      const [{ app }, { default: permissions }, { sqlite, createJazz }] = await Promise.all([
        import(${JSON.stringify(app)}),
        import(${JSON.stringify(permissions)}, { with: { type: "json" } }),
        import("jazz-tools/backend"),
      ]);
      const options = { app, permissions, store: sqlite({ path: ${JSON.stringify(host.database)}, blobs: "sqlite" }) };
      // Observe the external native close boundary through Jazz's pooled facade.
      // The CLI still receives creation options, never this instance.
      const native = createJazz(options);
      const close = native.close.bind(native);
      native.close = async () => { await close(); writeFileSync(${JSON.stringify(closed)}, "closed"); };
      return options;
    }`,
  );
  if (mode === "preview-failure") source = source.replace('{ id: "acct_cli" }', "{ id: null }");
  if (mode === "suspended-read") {
    source = source.replace(
      "let data;",
      `if (existsSync(${JSON.stringify(pending)})) {
        writeFileSync(${JSON.stringify(entered)}, "entered");
        return new Promise(() => {});
      }
      let data;`,
    );
  }
  await writeFile(host.config, source);
  return { ...host, closed, entered, pending };
}

async function managedHost() {
  const directory = await createHostDirectory(["synza", "@synza/stripe", "jazz-tools", "effect"]);
  const config = join(directory, "billingOptions.ts");
  const database = join(directory, "billing");
  await writeFile(join(directory, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(
    config,
    `
    import { plan } from "synza";
    import { stripe } from "@synza/stripe";
    export const billingOptions = {
      plans: [plan({ id: "free", includes: [] })],
      plugins: [stripe({ apiKey: "sk_test_publish", signingSecret: "whsec_publish" })],
    };
    export const publicationTarget = { type: "sqlite", path: ${JSON.stringify(database)}, blobs: "sqlite" };
  `,
  );
  return { directory, config, database };
}

function run(args: string[], confirmation?: "enter" | "yes") {
  const output: string[] = [];
  const terminal = Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Queue.make<Terminal.Size>(),
    readInput: Effect.gen(function* () {
      const input = yield* Queue.make<Terminal.UserInput>();
      yield* Queue.offer(input, {
        input: confirmation === "yes" ? Option.some("y") : Option.none(),
        key: {
          name: confirmation === "yes" ? "y" : "return",
          ctrl: false,
          meta: false,
          shift: false,
        },
      });
      return input;
    }),
    readLine: Effect.succeed(""),
    display: () => Effect.void,
  });
  return Effect.runPromise(
    Command.runWith(command, { version: "0.0.0", renderErrors: false })(args).pipe(
      Effect.provideService(Terminal.Terminal, terminal),
      Effect.provide(NodeServices.layer),
      Effect.provideService(TerminalCapabilities.TerminalCapabilities, {
        canColor: false,
        canAnimate: false,
        canPrompt: confirmation !== undefined,
      }),
      Effect.provideService(Console.Console, {
        ...console,
        log: (...values: unknown[]) => {
          output.push(values.join(" "));
        },
      }),
      Effect.as(output),
    ),
  );
}

// @lat: [[publishCatalog#Goal and invocation]]
describe("catalog publication command", () => {
  it.each(["preview-failure", "publish-failure"] as const)(
    "closes the native host connection after %s",
    async (mode) => {
      const { config, closed } = await nativePaidHost(mode);
      await expect(run(["publish", "--config", config, "--yes"])).rejects.toThrow();
      expect(await readFile(closed, "utf8")).toBe("closed");
      await unlink(closed);
      if (mode === "preview-failure") {
        await expect(run(["publish", "--config", config, "--dry-run"])).rejects.toThrow();
      } else {
        expect((await run(["publish", "--config", config, "--dry-run"])).join("\n")).toMatch(
          /paid.*keep.*blocked/,
        );
      }
      expect(await readFile(closed, "utf8")).toBe("closed");
    },
    20_000,
  );

  it("closes native host storage when a prepared provider read is interrupted", async () => {
    const { config, closed, entered, pending } = await nativePaidHost("suspended-read");
    const fiber = Effect.runFork(
      publish({ config, dryRun: true, yes: false }).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(Console.Console, { ...console, log: () => {} }),
      ),
    );
    try {
      await vi.waitFor(
        async () => {
          expect(await readFile(entered, "utf8")).toBe("entered");
        },
        { timeout: 5_000, interval: 10 },
      );
      await Effect.runPromise(Fiber.interrupt(fiber));
      const exit = await Effect.runPromise(Fiber.await(fiber));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) expect(Cause.hasInterrupts(exit.cause)).toBe(true);
      expect(await readFile(closed, "utf8")).toBe("closed");
      await unlink(pending);
      expect((await run(["publish", "--config", config, "--dry-run"])).join("\n")).toMatch(
        /paid.*createVersion.*incomplete/,
      );
    } finally {
      await Effect.runPromise(Fiber.interrupt(fiber));
    }
  }, 15_000);

  it("shows resolved paid terms without mutations, then publishes through the same provider", async () => {
    const { config, requests } = await paidHost();
    const preview = (await run(["publish", "--config", config, "--dry-run"])).join("\n");
    expect(preview).toContain("acct_cli (test)");
    expect(preview).toContain("20.00 USD/month");
    expect(preview).toContain("exclusive");
    expect(preview).toContain("messages: 5 message/month");
    expect((await requests()).every(({ method }) => method === "GET")).toBe(true);
    await run(["publish", "--config", config, "--yes"]);
    const writes = (await requests()).filter(({ method }) => method === "POST");
    expect(writes.map(({ path }) => path)).toEqual(["/v1/products", "/v1/prices"]);
    expect((await run(["publish", "--config", config, "--dry-run"])).join("\n")).toMatch(
      /paid.*keep.*ready/,
    );
    await run(["publish", "--config", config, "--yes"]);
    expect((await requests()).filter(({ method }) => method === "POST")).toEqual(writes);
  }, 20_000);

  it("shows unchanged blocked publication and does not replace the original remote work", async () => {
    const { config, requests } = await paidHost(true);
    await expect(run(["publish", "--config", config, "--yes"])).rejects.toThrow();
    const writes = (await requests()).filter(({ method }) => method === "POST");
    expect(writes).toHaveLength(2);
    expect((await run(["publish", "--config", config, "--dry-run"])).join("\n")).toMatch(
      /paid.*keep.*blocked/,
    );
    await expect(run(["publish", "--config", config, "--yes"])).rejects.toThrow(/blocked/);
    expect((await requests()).filter(({ method }) => method === "POST")).toEqual(writes);
  }, 20_000);

  // @lat: [[stripe#Catalog publication]]
  it("retries a failed name update after local declarations already match", async () => {
    const { config, product, failProductRead, requests } = await paidHost();
    await run(["publish", "--config", config, "--yes"]);
    await writeFile(
      config,
      (await readFile(config, "utf8")).replace('name: "Paid"', 'name: "Renamed"'),
    );
    await writeFile(failProductRead, "");
    await expect(run(["publish", "--config", config, "--yes"])).rejects.toThrow(
      "Could not retrieve the Stripe Product.",
    );
    expect(JSON.parse(await readFile(product, "utf8"))).toMatchObject({
      id: "prod_cli",
      name: "Paid",
    });
    await unlink(failProductRead);
    expect((await run(["publish", "--config", config, "--dry-run"])).join("\n")).toMatch(
      /paid v1: keep, ready/,
    );
    await run(["publish", "--config", config, "--yes"]);
    expect(JSON.parse(await readFile(product, "utf8"))).toMatchObject({
      id: "prod_cli",
      name: "Renamed",
    });
    expect((await requests()).filter(({ method }) => method === "POST")).toEqual([
      { path: "/v1/products", method: "POST" },
      { path: "/v1/prices", method: "POST" },
      { path: "/v1/products/prod_cli", method: "POST" },
    ]);
    expect((await run(["publish", "--config", config, "--dry-run"])).join("\n")).toMatch(
      /paid v1: keep, ready/,
    );
  }, 30_000);

  it("previews without retaining versions, then publishes and recognizes accepted readiness", async () => {
    const { config } = await managedHost();
    expect((await run(["publish", "--config", config, "--dry-run"])).join("\n")).toMatch(
      /free.*createVersion.*incomplete/,
    );
    // A second preview still sees a proposed first version, not retained progress.
    expect((await run(["publish", "--config", config, "--dry-run"])).join("\n")).toMatch(
      /free.*createVersion.*incomplete/,
    );
    expect((await run(["publish", "--config", config, "--yes"])).join("\n")).toMatch(
      /Published.*free/,
    );
    expect((await run(["publish", "--config", config, "--dry-run"])).join("\n")).toMatch(
      /free.*keep.*ready/,
    );
  }, 20_000);

  it("requires explicit confirmation off-terminal before opening storage", async () => {
    const { config, database } = await managedHost();
    await expect(run(["publish", "--config", config])).rejects.toThrow(/--yes/);
    await expect(stat(database)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("labels custom storage without exposing provider metadata", async () => {
    const { config } = await managedHost();
    const source = await readFile(config, "utf8");
    const app = new URL(
      "../../stripe/test/fixtures/generatedHost/jazz.generated.ts",
      import.meta.url,
    ).href;
    const permissions = new URL(
      "../../stripe/test/fixtures/generatedHost/jazz.permissions.json",
      import.meta.url,
    ).href;
    await writeFile(
      config,
      source.replace(
        /export const publicationTarget = .*;/,
        `export async function publicationTarget() {
          const [{ app }, { default: permissions }, { memory }] = await Promise.all([
            import(${JSON.stringify(app)}),
            import(${JSON.stringify(permissions)}, { with: { type: "json" } }),
            import("jazz-tools/backend"),
          ]);
          const store = {
            kind: "private-provider-kind",
            key: "private-provider-key",
            open: (context) => memory().open(context),
          };
          return { app, permissions, store };
        }`,
      ),
    );
    const output = (await run(["publish", "--config", config, "--dry-run"])).join("\n");
    expect(output).toContain("Storage: custom");
    expect(output).not.toContain("private-provider");
  }, 20_000);

  it("defaults confirmation to no and closes storage without accepting catalog data", async () => {
    const { config } = await managedHost();
    expect((await run(["publish", "--config", config], "enter")).join("\n")).toContain(
      "Publication cancelled.",
    );
    expect((await run(["publish", "--config", config, "--dry-run"])).join("\n")).toMatch(
      /free.*createVersion.*incomplete/,
    );
    expect((await run(["publish", "--config", config], "yes")).join("\n")).toContain(
      "Published: free v1",
    );
  }, 20_000);

  it("does not invoke a lazy publication target during schema generation", async () => {
    const { config, directory } = await managedHost();
    const source = await readFile(config, "utf8");
    await writeFile(
      config,
      source.replace(
        /export const publicationTarget = .*;/,
        'export async function publicationTarget() { throw new Error("Generated app is unavailable"); }',
      ),
    );
    await expect(
      generate({
        config,
        output: join(directory, "billingSchemas.ts"),
        yes: false,
      }),
    ).resolves.toBe("written");
  }, 20_000);

  it("fails safely when no publication target is configured", async () => {
    const { config } = await managedHost();
    await writeFile(
      config,
      (await readFile(config, "utf8")).replace(/export const publicationTarget = .*;/, ""),
    );
    await expect(run(["publish", "--config", config, "--yes"])).rejects.toThrow(
      /publicationTarget/,
    );
  });
});
