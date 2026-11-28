import { afterEach, describe, expect, it, vi } from "vitest";
import { createSynzaClient, SynzaError } from "../../src/client.ts";

const purchase = {
  planId: "pro",
  requestKey: "purchase-original",
  successUrl: "/billing?done=1",
  cancelUrl: "https://app.example/billing?cancel=1",
};
const accepted = { status: "accepted", paymentUrl: null };

afterEach(() => vi.unstubAllGlobals());

function respond(body: unknown, status = 200) {
  const fetch = vi.fn().mockResolvedValue(Response.json(body, { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

// @lat: [[billingApi#Client commands]]
describe("browser commands", () => {
  it.each([
    [undefined, "/synza/api/subscribe"],
    ["/", "/api/subscribe"],
    ["/billing/nested///", "/billing/nested/api/subscribe"],
    ["https://api.example/billing/", "https://api.example/billing/api/subscribe"],
  ])("posts to root %s with credentials and unchanged input", async (baseURL, url) => {
    const fetch = respond(accepted);
    const client = createSynzaClient({ baseURL });
    await expect(client.subscribe(purchase)).resolves.toEqual(accepted);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(url, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: expect.any(String),
    });
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual(purchase);
  });

  it("opens a portal without customer identity or navigation", async () => {
    const result = { url: "https://billing.example/portal" };
    const fetch = respond(result);
    await expect(createSynzaClient().customerPortal({ returnUrl: "/billing" })).resolves.toEqual(
      result,
    );
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/synza/api/customer-portal", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: '{"returnUrl":"/billing"}',
    });
  });

  it.each([
    "",
    "relative",
    "//api.example/synza",
    "ftp://api.example/synza",
    "/synza?x=1",
    "/synza#part",
    "https://api.example/synza?x=1",
    "https://user:secret@api.example/synza",
    "/synza\\other",
    "/synza\n",
    "/synza\u0000",
  ])("rejects malformed root %j before fetch", (baseURL) => {
    const fetch = respond(accepted);
    expect(() => createSynzaClient({ baseURL })).toThrow(SynzaError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    null,
    {},
    { ...purchase, planId: "" },
    { ...purchase, planId: 1n },
    { ...purchase, requestKey: null },
    { ...purchase, customerId: "untrusted" },
    { ...purchase, toJSON: () => null },
  ])("rejects invalid purchase input without fetch", async (input) => {
    const fetch = respond(accepted);
    // @ts-expect-error Runtime boundary rejects malformed caller data.
    await expect(createSynzaClient().subscribe(input)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      status: undefined,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects unreadable input before fetch", async () => {
    const fetch = respond(accepted);
    const input = {
      ...purchase,
      get requestKey(): string {
        throw new Error("private");
      },
    };
    await expect(createSynzaClient().subscribe(input)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      status: undefined,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects invalid portal input without fetch", async () => {
    const fetch = respond({ url: "https://billing.example" });
    await expect(createSynzaClient().customerPortal({ returnUrl: "" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

// @lat: [[billingApi#Shared errors]]
describe("browser failures", () => {
  it("decodes server errors through the shared class and preserves status", async () => {
    const fetch = respond({ code: "OUTCOME_UNKNOWN", message: "Retain the request key." }, 503);
    const error = await createSynzaClient()
      .subscribe(purchase)
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(SynzaError);
    expect(error).toMatchObject({
      code: "OUTCOME_UNKNOWN",
      message: "Retain the request key.",
      status: 503,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not retry a transport failure or invent a status", async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError("private transport detail"));
    vi.stubGlobal("fetch", fetch);
    await expect(createSynzaClient().subscribe(purchase)).rejects.toMatchObject({
      code: "TRANSPORT_ERROR",
      status: undefined,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([200, 502])("preserves status %i for unreadable JSON", async (status) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<html>bad", { status, headers: { "content-type": "application/json" } }),
      ),
    );
    await expect(createSynzaClient().subscribe(purchase)).rejects.toMatchObject({
      code: "RESPONSE_ERROR",
      status,
    });
  });

  it.each([
    Response.json(accepted, { status: 201 }),
    new Response(JSON.stringify(accepted), { headers: { "content-type": "text/plain" } }),
  ])("rejects responses outside the HTTP contract", async (response) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    await expect(createSynzaClient().subscribe(purchase)).rejects.toMatchObject({
      code: "RESPONSE_ERROR",
      status: response.status,
    });
  });

  it.each([null, {}, { code: "bad code", message: "bad" }, { code: "FORBIDDEN", message: 1 }])(
    "rejects invalid error bodies %j",
    async (body) => {
      respond(body, 403);
      await expect(createSynzaClient().subscribe(purchase)).rejects.toMatchObject({
        code: "RESPONSE_ERROR",
        status: 403,
      });
    },
  );
});

// @lat: [[billingApi#Billing interaction results]]
describe("browser result decoding", () => {
  it.each([
    { status: "scheduled", paymentUrl: null, requiredAction: null },
    {
      status: "pending",
      paymentUrl: null,
      requiredAction: { type: "authenticate", paymentIntentId: "pi_1" },
    },
    { status: "interaction_required", paymentUrl: "https://checkout.example/session" },
    {
      status: "interaction_required",
      paymentUrl: null,
      invoice: {
        currency: "usd",
        hostedUrl: "https://billing.example/invoice",
        providerInvoiceId: "in_1",
        status: null,
        totalAmount: Number.MAX_SAFE_INTEGER,
      },
    },
  ])("returns valid result unchanged: %j", async (result) => {
    respond(result);
    await expect(createSynzaClient().subscribe(purchase)).resolves.toEqual(result);
  });

  const invoice = {
    currency: "usd",
    hostedUrl: null,
    providerInvoiceId: "in_1",
    status: "open",
    totalAmount: 10,
  };
  it.each([
    null,
    {},
    { ...accepted, status: "active" },
    { status: "accepted" },
    { ...accepted, paymentUrl: 1 },
    { ...accepted, requiredAction: {} },
    { ...accepted, paymentUrl: "javascript:alert(1)" },
    { ...accepted, requiredAction: { type: "auth", paymentIntentId: null } },
    { ...accepted, invoice: null },
    { ...accepted, invoice: { ...invoice, totalAmount: 1.5 } },
    { ...accepted, invoice: { ...invoice, totalAmount: Number.MAX_SAFE_INTEGER + 1 } },
    { ...accepted, invoice: { ...invoice, hostedUrl: false } },
    { ...accepted, invoice: { ...invoice, hostedUrl: "not-a-url" } },
    { ...accepted, invoice: { ...invoice, status: 1 } },
    { ...accepted, invoice: { ...invoice, currency: 1 } },
    { ...accepted, invoice: { ...invoice, providerInvoiceId: null } },
    { status: "interaction_required", paymentUrl: null },
    { status: "interaction_required", paymentUrl: "" },
    { status: "interaction_required", paymentUrl: null, invoice },
  ])("rejects malformed success %j", async (result) => {
    respond(result);
    await expect(createSynzaClient().subscribe(purchase)).rejects.toMatchObject({
      code: "RESPONSE_ERROR",
      status: 200,
    });
  });

  it.each([null, {}, { url: null }, { url: "" }])(
    "rejects malformed portal result %j",
    async (result) => {
      respond(result);
      await expect(
        createSynzaClient().customerPortal({ returnUrl: "/billing" }),
      ).rejects.toMatchObject({ code: "RESPONSE_ERROR", status: 200 });
    },
  );
});
