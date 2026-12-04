import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SynzaError } from "../../src/errors/synzaError.ts";
import { createSynzaClient } from "../../src/transport/client.ts";

afterEach(() => vi.unstubAllGlobals());

describe("billing transport boundary", () => {
  it("does not retry a lost mutation response or invent a status", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("private transport detail"));
    vi.stubGlobal("fetch", fetch);
    await expect(
      createSynzaClient().subscribe({
        planId: "plan",
        requestKey: "original",
        successUrl: "/ok",
        cancelUrl: "/cancel",
      }),
    ).rejects.toMatchObject({ code: "TRANSPORT_ERROR", status: undefined });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps response failures distinct from transport failures", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("invalid", { status: 502 })));
    await expect(
      createSynzaClient().customerPortal({ returnUrl: "/billing" }),
    ).rejects.toMatchObject({ code: "RESPONSE_ERROR", status: 502 });
  });

  it("passes the original webhook Request without command parsing or identification", async () => {
    const { makeBillingHandler } = await import("../../src/transport/handler.ts");
    const request = new Request("https://app.example/synza/webhook", {
      method: "POST",
      body: "raw",
    });
    let received: Request | undefined;
    const identify = vi.fn();
    const handler = makeBillingHandler({
      runtime: { guard: (effect) => effect, guardHandler: (handler) => handler },
      identify,
      webhook: (input) => {
        received = input;
        return Effect.succeed(new Response(null, { status: 204 }));
      },
      execute: () => Effect.die("not a command"),
    });
    expect((await Effect.runPromise(handler(request))).status).toBe(204);
    expect(received).toBe(request);
    expect(identify).not.toHaveBeenCalled();
  });

  it("does not expose private defects in HTTP responses", async () => {
    const { makeBillingHandler } = await import("../../src/transport/handler.ts");
    const handler = makeBillingHandler({
      runtime: { guard: (effect) => effect, guardHandler: (handler) => handler },
      identify: () => ({ customerId: "customer" }),
      webhook: () => Effect.succeed(new Response()),
      execute: () => Effect.die(new SynzaError({ code: "INTERNAL_ERROR", message: "secret" })),
    });
    const response = await Effect.runPromise(
      handler(
        new Request("https://app.example/synza/api/customer-portal", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ returnUrl: "/billing" }),
        }),
      ),
    );
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("secret");
  });
});
