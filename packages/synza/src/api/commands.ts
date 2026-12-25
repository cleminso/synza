/* Share browser command paths, wire types and result checks without loading server code. */
import type { CustomerPortalInput, CustomerPortalRequest } from "#customer/portal.ts";
import type {
  AddPaymentMethodInput,
  AddPaymentMethodRequest,
  AddPaymentMethodResult,
  SetDefaultPaymentMethodInput,
  SetDefaultPaymentMethodRequest,
  SetDefaultPaymentMethodResult,
} from "#payment-method/operations.ts";
import type {
  BrowserPurchase,
  PurchaseInput,
  PurchaseRequest,
  PurchaseResult,
} from "#purchase/contracts.ts";
import type {
  CancelResult,
  EndInput,
  EndCommandRequest,
  ResumeResult,
  SubscribeInput,
  SubscribeRequest,
  SubscribeResult,
} from "#subscription/contracts.ts";

import { isBrowserAction } from "./actions.ts";
import type { BrowserAction } from "./actions.ts";
import { nonBlank, only, record } from "./validation.ts";

interface Contract<Request, Input, Result, BrowserInput = Omit<Input, "customerId">> {
  request: Request;
  input: Input;
  browser: BrowserInput;
  result: Result;
}

interface Contracts<Id extends string = string, Action = BrowserAction> {
  customerPortal: Contract<CustomerPortalRequest, CustomerPortalInput, { readonly url: string }>;
  addPaymentMethod: Contract<
    AddPaymentMethodRequest,
    AddPaymentMethodInput,
    AddPaymentMethodResult
  >;
  setDefaultPaymentMethod: Contract<
    SetDefaultPaymentMethodRequest,
    SetDefaultPaymentMethodInput,
    SetDefaultPaymentMethodResult
  >;
  subscribe: Contract<SubscribeRequest, SubscribeInput<Id>, SubscribeResult<Action>>;
  cancel: Contract<EndCommandRequest, EndInput<Id>, CancelResult>;
  resume: Contract<EndCommandRequest, EndInput<Id>, ResumeResult>;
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
  customerPortal: defineCommand("customerPortal", isNavigation),
  addPaymentMethod: defineCommand("addPaymentMethod", isNavigation),
  setDefaultPaymentMethod: defineCommand(
    "setDefaultPaymentMethod",
    (value): value is SetDefaultPaymentMethodResult =>
      record(value) && value.status === "accepted" && only(value, "status"),
  ),
  subscribe: defineCommand("subscribe", isSubscription),
  cancel: defineCommand(
    "cancel",
    (value): value is CancelResult =>
      record(value) && value.status === "scheduled" && only(value, "status"),
  ),
  resume: defineCommand(
    "resume",
    (value): value is ResumeResult =>
      record(value) && value.status === "accepted" && only(value, "status"),
  ),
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

// @lat: [[subscription#Subscription results]]
function isSubscription(value: unknown): value is SubscribeResult<BrowserAction> {
  if (!record(value)) return false;
  if (value.status === "pending" && "reason" in value)
    return (
      value.paymentUrl === null &&
      only(value, "status", "paymentUrl", "reason") &&
      (value.reason === "customer_location" ||
        value.reason === "provider" ||
        value.reason === "unknown")
    );
  if (value.status !== "interaction_required")
    return (
      (value.status === "accepted" || value.status === "pending" || value.status === "scheduled") &&
      value.paymentUrl === null &&
      only(value, "status", "paymentUrl")
    );
  if (!interaction(value) || !only(value, "status", "paymentUrl", "requiredAction", "invoice"))
    return false;
  if (!("invoice" in value)) return true;
  const { invoice } = value;
  return (
    value.paymentUrl !== null &&
    record(invoice) &&
    only(invoice, "invoiceId", "status", "currency", "totalAmount", "hostedUrl") &&
    nonBlank(invoice.invoiceId) &&
    nonBlank(invoice.currency) &&
    nonBlank(invoice.status) &&
    Number.isSafeInteger(invoice.totalAmount) &&
    (invoice.hostedUrl === null || invoice.hostedUrl === value.paymentUrl)
  );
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

function isNavigation(value: unknown): value is { readonly url: string } {
  return (
    record(value) && only(value, "url") && hostedUrl(value.url) && !value.url.includes("_secret_")
  );
}

function hostedUrl(value: unknown): value is string {
  if (typeof value !== "string" || !/^https:\/\//i.test(value) || /[\s\\\p{Cc}]/u.test(value))
    return false;
  const url = URL.parse(value);
  return url !== null && !url.username && !url.password;
}
