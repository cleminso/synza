import { Cause, Effect, Exit, Fiber } from "effect";
import { expect, it, vi } from "vitest";

const faults = vi.hoisted(() => ({
  write: new Error("write failed"),
  close: new Error("close failed"),
  unlink: new Error("unlink failed"),
  removed: false,
  holdWrite: false,
  writeStarted: undefined as (() => void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  lstat: async () => {
    throw Object.assign(new Error("absent"), { code: "ENOENT" });
  },
  open: async () => ({
    writeFile: async () => {
      if (faults.holdWrite) {
        faults.writeStarted?.();
        return await new Promise<void>(() => {});
      }
      throw faults.write;
    },
    close: async () => {
      throw faults.close;
    },
  }),
  unlink: async () => {
    faults.removed = true;
    throw faults.unlink;
  },
}));

import { writeGeneratedFile } from "../src/generation.ts";

// @lat: [[storage#Resource ownership and Effect bridges]]
it("retains write and both cleanup failures, and attempts every release", async () => {
  const exit = await Effect.runPromiseExit(
    writeGeneratedFile("/unused/billing.ts", "source", false),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    expect(Cause.hasDies(exit.cause)).toBe(true);
    const rendered = String(exit.cause);
    expect(rendered).toContain("write failed");
    expect(rendered).toContain("close failed");
    expect(rendered).toContain("unlink failed");
  }
  expect(faults.removed).toBe(true);
});

it("releases the file after interruption and retains cleanup failures", async () => {
  faults.holdWrite = true;
  faults.removed = false;
  const started = new Promise<void>((resolve) => {
    faults.writeStarted = resolve;
  });
  const fiber = Effect.runFork(writeGeneratedFile("/unused/billing.ts", "source", false));
  await started;
  await Effect.runPromise(Fiber.interrupt(fiber));
  const exit = await Effect.runPromise(Fiber.await(fiber));
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    expect(Cause.hasInterrupts(exit.cause)).toBe(true);
    expect(String(exit.cause)).toContain("close failed");
    expect(String(exit.cause)).toContain("unlink failed");
  }
  expect(faults.removed).toBe(true);
});
