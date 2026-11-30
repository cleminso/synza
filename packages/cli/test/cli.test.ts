import { readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { describe, expect, it } from "vitest";
import { command } from "../src/cli.ts";
import { createHostDirectory } from "./host.fixture.ts";

const run = (args: string[]) =>
  Effect.runPromise(
    Command.runWith(command, { version: "0.0.0", renderErrors: false })(args).pipe(
      Effect.provide(NodeServices.layer),
    ),
  );

describe("synza command", () => {
  it("parses cwd-relative paths and --yes through Effect Command", async () => {
    const directory = await createHostDirectory(["synza"]);
    const config = join(directory, "billingOptions.ts");
    const output = join(directory, "billingSchemas.ts");
    await writeFile(
      config,
      `
      import { stripe } from ${JSON.stringify(new URL("../../stripe/src/index.ts", import.meta.url).href)};
      export const billingOptions = {
        plans: [], plugins: [stripe({ apiKey: "sk_test_cli", signingSecret: "whsec_cli" })]
      };
    `,
    );
    await writeFile(output, "host edits");
    await run([
      "generate",
      "--config",
      relative(process.cwd(), config),
      "--output",
      relative(process.cwd(), output),
      "--yes",
    ]);
    expect(await readFile(output, "utf8")).toContain("export const tables");
  });

  it("rejects an unknown flag rather than treating it as confirmation", async () => {
    await expect(run(["generate", "--push"])).rejects.toThrow();
  });
});
