/* Share browser command paths, wire types and result checks without loading server code. */
import type {
  BrowserPurchase,
  PurchaseInput,
  PurchaseRequest,
  PurchaseResult,
} from "#purchase/contracts.ts";
import type {
  RenewalInput,
  RenewalRequest,
  SubscribeInput,
  SubscribeRequest,
} from "#subscription/api.ts";
import { renewalResults } from "#subscription/response.ts";
import type { SubscribeResult } from "#subscription/response.ts";

import { isBrowserAction } from "./actions.ts";
import type { BrowserAction } from "./actions.ts";
import { exact, only, record } from "./validation.ts";

interface Contract<Request, Input, Result, BrowserInput = Omit<Input, "customerId">> {
  request: Request;
  input: Input;
  browser: BrowserInput;
  result: Result;
}

interface Contracts<Id extends string = string, Action = BrowserAction> {
  subscribe: Contract<SubscribeRequest, SubscribeInput<Id>, SubscribeResult<Action>>;
  cancel: Contract<RenewalRequest, RenewalInput<Id>, typeof renewalResults.cancel>;
  resume: Contract<RenewalRequest, RenewalInput<Id>, typeof renewalResults.resume>;
  purchase: Contract<
    PurchaseRequest,
    PurchaseInput<Id>,
    PurchaseResult<Action>,
    BrowserPurchase<Id>
  >;
}

export type Requests = { [A in keyof Contracts]: Contracts[A]["request"] };
export type Inputs<Id extends string> = { [A in keyof Contracts]: Contracts<Id>[A]["input"] };
export type BrowserInputs<Id extends string> = {
  [A in keyof Contracts]: Contracts<Id>[A]["browser"];
};
export type Results<Action> = { [A in keyof Contracts]: Contracts<string, Action>[A]["result"] };

export type Command = {
  [A in keyof Requests]: { readonly action: A; readonly input: Requests[A] };
}[keyof Requests];

// @lat: [[billingApi#Client commands]]
export const commands = {
  subscribe: defineCommand("subscribe", isSubscription),
  cancel: defineCommand("cancel", status(renewalResults.cancel.status)),
  resume: defineCommand("resume", status(renewalResults.resume.status)),
  purchase: defineCommand("purchase", isPurchase),
} satisfies { [A in keyof Requests]: BrowserCommand<A> };

export interface BrowserCommand<A extends keyof Requests> {
  readonly action: A;
  readonly path: `/api/${A}`;
  readonly accepts: (value: unknown) => value is Results<BrowserAction>[A];
}

function defineCommand<A extends keyof Requests>(
  action: A,
  accepts: BrowserCommand<NoInfer<A>>["accepts"],
): BrowserCommand<A> {
  return { action, path: `/api/${action}`, accepts };
}

function status<S extends string>(expected: S) {
  return (value: unknown): value is { readonly status: S } =>
    record(value) && exact(value, "status") && value.status === expected;
}

// @lat: [[billingApi#Shared representations]]
function isSubscription(value: unknown): value is SubscribeResult<BrowserAction> {
  if (!record(value)) return false;
  switch (value.status) {
    case "accepted":
    case "scheduled":
      return value.paymentUrl === null && only(value, "status", "paymentUrl");
    case "pending":
      return (
        value.paymentUrl === null &&
        only(value, "status", "paymentUrl", "reason") &&
        (!("reason" in value) ||
          value.reason === "customer_location" ||
          value.reason === "provider" ||
          value.reason === "unknown")
      );
    case "interaction_required":
      return (
        only(value, "status", "paymentUrl", "requiredAction", "invoice") &&
        (!("invoice" in value) || invoice(value.invoice)) &&
        interaction(value)
      );
    default:
      return false;
  }
}

// @lat: [[purchase#Purchase results]]
function isPurchase(value: unknown): value is PurchaseResult<BrowserAction> {
  if (
    !record(value) ||
    typeof value.purchaseId !== "string" ||
    !/^(?:[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i.test(
      value.purchaseId,
    )
  )
    return false;
  if (value.status === "interaction_required")
    return (
      only(value, "purchaseId", "status", "paymentUrl", "requiredAction") && interaction(value)
    );
  return (
    (value.status === "accepted" || value.status === "pending") &&
    value.paymentUrl === null &&
    only(value, "purchaseId", "status", "paymentUrl")
  );
}

function interaction(value: Record<string, unknown>) {
  if (hostedUrl(value.paymentUrl)) return !("requiredAction" in value);
  return value.paymentUrl === null && isBrowserAction(value.requiredAction);
}

function invoice(value: unknown) {
  return (
    record(value) &&
    only(value, "invoiceId", "currency", "status", "totalAmount", "hostedUrl") &&
    text(value.invoiceId) &&
    text(value.currency) &&
    text(value.status) &&
    Number.isSafeInteger(value.totalAmount) &&
    (value.hostedUrl === null || hostedUrl(value.hostedUrl))
  );
}

function hostedUrl(value: unknown) {
  if (typeof value !== "string" || !/^https:\/\//i.test(value) || /[\s\\\p{Cc}]/u.test(value))
    return false;
  const url = URL.parse(value);
  return url !== null && !url.username && !url.password;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
