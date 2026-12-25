import { afterEach, expect, it, vi } from "vitest";

import { createSynzaClient, SynzaError } from "synza/client";

afterEach(() => {
  vi.unstubAllGlobals();
});

// @lat: [[billingApi#Client commands]]
it("exposes only browser commands and sends each selection to its own route", async () => {
  const client = createSynzaClient({ baseURL: "https://shop.test/billing" });
  const actions = ["cancel", "purchase", "resume", "subscribe"] as const;
  expect(Object.keys(client).sort()).toEqual(
    [...actions, "addPaymentMethod", "customerPortal", "setDefaultPaymentMethod"].sort(),
  );
  const request = vi
    .fn<typeof fetch>()
    .mockImplementation(async () =>
      Response.json({ code: "FORBIDDEN", message: "Denied" }, { status: 403 }),
    );
  vi.stubGlobal("fetch", request);
  for (const action of actions) {
    const input = { planId: "go" };
    await expect(client[action](input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(request).toHaveBeenLastCalledWith(
      `https://shop.test/billing/api/${action}`,
      expect.objectContaining({ method: "POST", body: JSON.stringify(input) }),
    );
  }
  expect(request).toHaveBeenCalledTimes(actions.length);
});

// @lat: [[billingApi#Client commands]]
it("checks navigation and preference responses on the two saved card routes", async () => {
  const client = createSynzaClient();
  const destinations = { successUrl: "/saved", cancelUrl: "/cancel" };
  const method = { paymentMethodId: "pm_saved" };
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ url: "javascript:bad" }))
    .mockResolvedValueOnce(
      Response.json({ url: "https://checkout.example", preparationId: "extra" }),
    )
    .mockResolvedValueOnce(Response.json({ status: "accepted", paymentUrl: null }));
  vi.stubGlobal("fetch", request);
  await expect(client.addPaymentMethod(destinations)).rejects.toMatchObject({
    code: "RESPONSE_ERROR",
  });
  await expect(client.addPaymentMethod(destinations)).rejects.toMatchObject({
    code: "RESPONSE_ERROR",
  });
  await expect(client.setDefaultPaymentMethod(method)).rejects.toMatchObject({
    code: "RESPONSE_ERROR",
  });
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    "/synza/api/addPaymentMethod",
    "/synza/api/addPaymentMethod",
    "/synza/api/setDefaultPaymentMethod",
  ]);
});

// @lat: [[billingApi#Shared representations]]
it("distinguishes scheduled selection from Cancel and Resume", async () => {
  const client = createSynzaClient();
  const scheduled = { status: "scheduled", paymentUrl: null };
  const input = { planId: "go" };
  vi.stubGlobal("fetch", async () => Response.json(scheduled));
  expect(await client.subscribe(input)).toEqual(scheduled);
  await expect(client.cancel(input)).rejects.toMatchObject({ code: "RESPONSE_ERROR" });
  vi.stubGlobal("fetch", async () => Response.json({ status: "scheduled" }));
  expect(await client.cancel(input)).toEqual({ status: "scheduled" });
  await expect(client.resume(input)).rejects.toMatchObject({ code: "RESPONSE_ERROR" });
  await expect(client.subscribe(input)).rejects.toMatchObject({ code: "RESPONSE_ERROR" });
  vi.stubGlobal("fetch", async () => Response.json({ status: "accepted" }));
  expect(await client.resume(input)).toEqual({ status: "accepted" });
  await expect(client.cancel(input)).rejects.toMatchObject({ code: "RESPONSE_ERROR" });
});

// @lat: [[billingApi#Customer resolution]]
it("does not send a supplied Customer identity", async () => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", request);
  const selection = { planId: "free", customerId: "someone" };
  await expect(createSynzaClient().subscribe(selection)).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
  await expect(createSynzaClient().purchase(selection)).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
  expect(request).not.toHaveBeenCalled();
});

// @lat: [[billingApi#Shared representations]]
it("preserves hosted and provider interactions without following them", async () => {
  const hosted = {
    status: "interaction_required",
    paymentUrl: "https://billing.example/pay",
    purchaseId: "9de8bf65-0db8-41ee-aa65-77bd7367d23f",
  };
  const direct = {
    status: "interaction_required",
    paymentUrl: null,
    purchaseId: "ce68ecfb-5888-49a2-9482-0a9c152bb324",
    requiredAction: { type: "use_stripe_sdk", paymentIntentId: "pi_test", clientSecret: "test" },
  };
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(hosted))
    .mockResolvedValueOnce(Response.json(direct));
  vi.stubGlobal("fetch", request);
  const client = createSynzaClient();
  expect(await client.purchase({ planId: "pack", interaction: "hosted" })).toEqual(hosted);
  expect(await client.purchase({ planId: "pack" })).toEqual(direct);
  expect(request).toHaveBeenCalledTimes(2);
});

// @lat: [[billingApi#Shared representations]]
it("rejects unusable hosted URLs", async () => {
  const sdk = createSynzaClient();
  for (const paymentUrl of [
    "   ",
    "not a URL",
    "javascript:void(0)",
    "https://user@test.example/pay",
  ]) {
    const result = { status: "interaction_required", paymentUrl };
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({ ...result, purchaseId: "ce68ecfb-5888-49a2-9482-0a9c152bb324" }),
        ),
    );
    await expect(sdk.purchase({ planId: "pack" })).rejects.toMatchObject({
      code: "RESPONSE_ERROR",
      status: 200,
    });
  }
});

// @lat: [[billingApi#Shared representations]]
it("rejects unsupported or malformed payment actions", async () => {
  const valid = { type: "use_stripe_sdk", paymentIntentId: "pi_test", clientSecret: "test" };
  const sdk = createSynzaClient();
  for (const requiredAction of [
    { type: "use_stripe_sdk" },
    { ...valid, clientSecret: "  " },
    { ...valid, paymentIntentId: "" },
    { ...valid, extra: true },
    { ...valid, type: "unknown" },
  ]) {
    const result = { status: "interaction_required", paymentUrl: null, requiredAction };
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ ...result, purchaseId: "ce68ecfb-5888-49a2-9482-0a9c152bb324" }),
      );
    vi.stubGlobal("fetch", request);
    await expect(sdk.purchase({ planId: "pack" })).rejects.toMatchObject({
      code: "RESPONSE_ERROR",
      status: 200,
    });
    expect(request).toHaveBeenCalledTimes(1);
  }
});

// @lat: [[billingApi#Shared errors]]
it("uses the code and status, not server prose, to identify a public failure", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ code: "FORBIDDEN", message: "alternate server text" }, { status: 403 }),
      ),
  );
  const error = await createSynzaClient()
    .purchase({ planId: "pack" })
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(SynzaError);
  expect(error).toMatchObject({
    code: "FORBIDDEN",
    status: 403,
    message: "Billing action denied.",
  });
});

// @lat: [[billingApi#Client commands]]
it("sends credentialed POSTs without exposing server operations", async () => {
  const id = "ce68ecfb-5888-49a2-9482-0a9c152bb324";
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ status: "accepted", paymentUrl: null, purchaseId: id }))
    .mockResolvedValueOnce(Response.json({ status: "pending", paymentUrl: null, purchaseId: id }));
  vi.stubGlobal("fetch", request);
  const client = createSynzaClient();
  expect(Object.keys(client).sort()).toEqual([
    "addPaymentMethod",
    "cancel",
    "customerPortal",
    "purchase",
    "resume",
    "setDefaultPaymentMethod",
    "subscribe",
  ]);
  const input = { planId: "pack" };
  expect(await client.purchase(input)).toEqual({
    status: "accepted",
    paymentUrl: null,
    purchaseId: id,
  });
  expect(await createSynzaClient({ baseURL: "/" }).purchase({ purchaseId: id })).toEqual({
    status: "pending",
    paymentUrl: null,
    purchaseId: id,
  });
  expect(request.mock.calls.map(([url]) => url)).toEqual(["/synza/api/purchase", "/api/purchase"]);
  expect(request.mock.calls[0][1]).toMatchObject({
    method: "POST",
    credentials: "include",
    body: JSON.stringify(input),
    headers: { "Content-Type": "application/json" },
  });
});

// @lat: [[billingApi#Client commands]]
it("rejects ambiguous or unsafe roots before sending any request", () => {
  for (const baseURL of [
    "",
    "billing",
    "//host",
    "/a\\b",
    "/a?",
    "/a#",
    "/a b",
    "/\u0000",
    "ftp://example.com",
    "https://user:pass@example.com",
    "https:///example.com",
    "/a/../b",
    "/%2e%2e//host",
  ]) {
    expect(() => createSynzaClient({ baseURL }), baseURL).toThrow();
  }
});

// @lat: [[billingApi#Shared errors]]
it("requires HTTP 200 for a successful mutation", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json(
      {
        status: "accepted",
        paymentUrl: null,
        purchaseId: "ce68ecfb-5888-49a2-9482-0a9c152bb324",
      },
      { status: 202 },
    ),
  );
  vi.stubGlobal("fetch", request);
  await expect(createSynzaClient().purchase({ planId: "pack" })).rejects.toMatchObject({
    code: "RESPONSE_ERROR",
    status: 202,
  });
  expect(request).toHaveBeenCalledTimes(1);
});

// @lat: [[billingApi#Client commands]]
it("does not retry uncertain mutations or expose rejected response details", async () => {
  const purchaseId = "ce68ecfb-5888-49a2-9482-0a9c152bb324";
  const request = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("private"))
    .mockResolvedValueOnce(new Response("private", { status: 502 }))
    .mockResolvedValueOnce(Response.json({ code: "CONFLICT", message: "private" }, { status: 403 }))
    .mockResolvedValueOnce(
      Response.json({ purchaseId, status: "accepted", paymentUrl: null, secret: "private" }),
    )
    .mockResolvedValueOnce(
      Response.json({ purchaseId, status: "interaction_required", paymentUrl: null }),
    )
    .mockResolvedValueOnce(
      Response.json({ purchaseId, status: "pending", paymentUrl: null, reason: "invalid" }),
    );
  vi.stubGlobal("fetch", request);
  const client = createSynzaClient();
  for (const status of [undefined, 502, 403, 200, 200, 200]) {
    const error = await client.purchase({ planId: "pack" }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(SynzaError);
    expect(error).toMatchObject({
      code: status === undefined ? "TRANSPORT_ERROR" : "RESPONSE_ERROR",
      status,
    });
    expect(String(error)).not.toContain("private");
  }
  expect(request).toHaveBeenCalledTimes(6);
});
