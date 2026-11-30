import { randomUUID } from "node:crypto";
import { link, lstat, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { loadConfiguration } from "./configuration.ts";
import { GenerationError, renderBillingSchemas } from "./schema.ts";

function isMissing(cause: unknown) {
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT";
}

async function existingOutput(output: string): Promise<Buffer | undefined> {
  try {
    const status = await lstat(output);
    if (!status.isFile()) throw new GenerationError(`Output must be a regular file: ${output}`);
    return await readFile(output);
  } catch (cause) {
    if (isMissing(cause)) return undefined;
    throw cause;
  }
}

export async function writeGeneratedFile(output: string, source: string, yes: boolean) {
  const bytes = Buffer.from(source);
  const existing = await existingOutput(output);
  if (existing?.equals(bytes)) return "unchanged";
  if (existing && !yes) {
    throw new GenerationError(`Output differs: ${output}. Use --yes to replace it.`);
  }
  const temporary = join(dirname(output), `.${basename(output)}.${randomUUID()}.tmp`);
  const file = await open(temporary, "wx");
  try {
    await file.writeFile(bytes);
    await file.close();
    if (yes) {
      await rename(temporary, output);
    } else {
      // Hard-link publication cannot replace a file created after the existence check.
      await link(temporary, output);
    }
  } finally {
    await file.close();
    await unlink(temporary).catch((cause: unknown) => {
      if (!isMissing(cause)) throw cause;
    });
  }
  return "written";
}

export async function generate(options: {
  readonly config: string;
  readonly output: string;
  readonly yes: boolean;
}) {
  const config = resolve(options.config);
  const output = resolve(options.output);
  if (config === output) throw new GenerationError("Config and output paths must be different.");
  try {
    const inputIdentity = await stat(config);
    const outputIdentity = await stat(output);
    if (inputIdentity.dev === outputIdentity.dev && inputIdentity.ino === outputIdentity.ino) {
      throw new GenerationError("Config and output paths must be different.");
    }
  } catch (cause) {
    if (!isMissing(cause)) throw cause;
  }
  const { definition } = await loadConfiguration(config);
  const source = renderBillingSchemas(definition.tables);
  return await writeGeneratedFile(output, source, options.yes);
}
