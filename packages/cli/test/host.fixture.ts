import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { onTestFinished } from "vitest";

const packageRoots = {
  synza: fileURLToPath(new URL("../../synza", import.meta.url)),
  "@synza/stripe": fileURLToPath(new URL("../../stripe", import.meta.url)),
  "jazz-tools": resolve(dirname(fileURLToPath(import.meta.resolve("jazz-tools"))), ".."),
  effect: resolve(dirname(fileURLToPath(import.meta.resolve("effect"))), ".."),
};

export async function createHostDirectory(
  packages: readonly (keyof typeof packageRoots)[] = [],
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "synza-cli-"));
  onTestFinished(() => rm(directory, { recursive: true }));
  for (const name of packages) {
    const target = join(directory, "node_modules", name);
    await mkdir(dirname(target), { recursive: true });
    await symlink(packageRoots[name], target, "dir");
  }
  return directory;
}
