import type { CustomerPortalResult } from "#customer/customerPortal.command.ts";
import { SynzaError } from "#error/synzaError.ts";
import {
  billingCommands,
  billingDefaultBasePath,
  billingHttpMethod,
  type CustomerPortalInput,
  type SubscribeInput,
} from "#http/billing.contract.ts";
import type { SubscribeResult } from "#subscription/purchase.model.ts";

export { SynzaError };
export type { CustomerPortalInput, CustomerPortalResult, SubscribeInput, SubscribeResult };

export type SynzaClientOptions = { readonly baseURL?: string | undefined };

type ClientPlanId<Billing> = Billing extends {
  readonly subscribe: (input: infer Input) => unknown;
}
  ? Input extends { readonly planId: infer Id extends string }
    ? Id
    : string
  : string;

// @lat: [[billingApi#Client commands]]
export function createSynzaClient<Billing = unknown>(options: SynzaClientOptions = {}) {
  const root = normalizeBaseURL(
    options.baseURL === undefined ? billingDefaultBasePath : options.baseURL,
  );

  return {
    async subscribe(
      input: SubscribeInput & { readonly planId: ClientPlanId<Billing> },
    ): Promise<SubscribeResult> {
      const command = billingCommands.subscribe;
      const body = serializeInput(input, command.required, command.optional);
      const response = await send(`${root}${command.path}`, body);
      const result: unknown = await decode(response);
      if (!isSubscribeResult(result)) throw responseError(response.status);
      return result;
    },
    async customerPortal(input: CustomerPortalInput): Promise<CustomerPortalResult> {
      const command = billingCommands.customerPortal;
      const body = serializeInput(input, command.required, command.optional);
      const response = await send(`${root}${command.path}`, body);
      const result: unknown = await decode(response);
      if (!isRecord(result) || !isUsableURL(result.url)) throw responseError(response.status);
      return { url: result.url };
    },
  };
}

function normalizeBaseURL(baseURL: string): string {
  if (
    typeof baseURL !== "string" ||
    baseURL.length === 0 ||
    /[\s\p{Cc}\\?#]/u.test(baseURL) ||
    baseURL.startsWith("//")
  ) {
    throw invalidInput("Invalid Synza baseURL.");
  }
  if (!baseURL.startsWith("/")) {
    try {
      const url = new URL(baseURL);
      if (
        !/^https?:\/\//u.test(baseURL) ||
        (url.protocol !== "https:" && url.protocol !== "http:") ||
        url.username !== "" ||
        url.password !== ""
      ) {
        throw invalidInput("Invalid Synza baseURL.");
      }
    } catch {
      throw invalidInput("Invalid Synza baseURL.");
    }
  }
  return baseURL.replace(/\/+$/u, "");
}

function invalidInput(message: string): SynzaError {
  return new SynzaError({ code: "INVALID_INPUT", message });
}

// Inputs contain only flat strings. Copy once to avoid serializing caller toJSON hooks.
function serializeInput(
  input: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): string {
  try {
    if (
      !isRecord(input) ||
      Object.keys(input).some((key) => !required.includes(key) && !optional.includes(key))
    ) {
      throw invalidInput("Invalid billing command input.");
    }
    const body: Record<string, string> = {};
    for (const key of [...required, ...optional]) {
      const value = input[key];
      if (value === undefined && optional.includes(key)) continue;
      if (typeof value !== "string" || value.trim().length === 0) {
        throw invalidInput("Invalid billing command input.");
      }
      body[key] = value;
    }
    return JSON.stringify(body);
  } catch {
    throw invalidInput("Invalid billing command input.");
  }
}

// @lat: [[billingApi#Purchase request identity and reentry]]
// A lost response does not permit repeating billing effects. Never retry here.
async function send(url: string, body: string): Promise<Response> {
  try {
    const options: RequestInit = {
      method: billingHttpMethod,
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body,
    };
    return await fetch(url, options);
  } catch {
    throw new SynzaError({
      code: "TRANSPORT_ERROR",
      message: "The billing request did not receive a response.",
    });
  }
}

// @lat: [[billingApi#Shared errors]]
async function decode(response: Response): Promise<unknown> {
  if (!/^application\/json\s*(?:;.*)?$/i.test(response.headers.get("content-type") ?? "")) {
    throw responseError(response.status);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw responseError(response.status);
  }
  if (!response.ok) {
    if (
      !isRecord(body) ||
      typeof body.code !== "string" ||
      !/^[A-Z][A-Z0-9_]*$/u.test(body.code) ||
      typeof body.message !== "string"
    ) {
      throw responseError(response.status);
    }
    throw new SynzaError({ code: body.code, message: body.message, status: response.status });
  }
  if (response.status !== 200) throw responseError(response.status);
  return body;
}

function responseError(status: number): SynzaError {
  return new SynzaError({
    code: "RESPONSE_ERROR",
    message: "The billing response is unreadable or invalid.",
    status,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isUsableURL(value: unknown): value is string {
  if (typeof value !== "string" || /[\s\p{Cc}\\]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

// @lat: [[billingApi#Billing interaction results]]
function isSubscribeResult(value: unknown): value is SubscribeResult {
  if (
    !isRecord(value) ||
    !["accepted", "scheduled", "interaction_required", "pending"].includes(
      typeof value.status === "string" ? value.status : "",
    ) ||
    !(value.paymentUrl === null || isUsableURL(value.paymentUrl))
  ) {
    return false;
  }
  const action = value.requiredAction;
  if (
    action !== undefined &&
    action !== null &&
    (!isRecord(action) ||
      typeof action.type !== "string" ||
      (action.paymentIntentId !== undefined && typeof action.paymentIntentId !== "string"))
  ) {
    return false;
  }
  const invoice = value.invoice;
  if (
    invoice !== undefined &&
    (!isRecord(invoice) ||
      typeof invoice.currency !== "string" ||
      !(invoice.hostedUrl === null || isUsableURL(invoice.hostedUrl)) ||
      typeof invoice.providerInvoiceId !== "string" ||
      !isNullableString(invoice.status) ||
      typeof invoice.totalAmount !== "number" ||
      !Number.isSafeInteger(invoice.totalAmount))
  ) {
    return false;
  }
  return (
    value.status !== "interaction_required" ||
    isUsableURL(value.paymentUrl) ||
    (isRecord(invoice) && isUsableURL(invoice.hostedUrl))
  );
}
