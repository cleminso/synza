/* Send authorized browser commands without loading Synza server configuration. */
import type { BrowserPurchase } from "#purchase/input.ts";
import type { PaymentProvider } from "#setup/provider.ts";

import type { BrowserAction } from "./actions.ts";
import { commands } from "./commands.ts";
import type { BrowserCommand, Requests, Results } from "./commands.ts";
import { errors, isServerCode, SynzaError } from "./error.ts";
import { record } from "./validation.ts";

export { SynzaError, type SynzaErrorCode } from "./error.ts";

type Server = { readonly options: { readonly plans: readonly { readonly id: string }[] } };

type ActionFor<B extends Server> = B["options"] extends {
  readonly provider: PaymentProvider<infer Action>;
}
  ? Extract<BrowserAction, Action>
  : BrowserAction;

type ClientInput<A extends keyof Requests, Id extends string> = {
  [K in keyof Requests[A] as Exclude<K, "customerId">]: K extends "planId" ? Id : Requests[A][K];
};
type ClientMethods<Id extends string, Action> = {
  readonly [A in keyof Requests]: (
    input: A extends "purchase" ? BrowserPurchase<Id> : ClientInput<A, Id>,
  ) => Promise<Results<Action>[A]>;
};

export interface SynzaClient<
  Id extends string = string,
  Action extends BrowserAction = BrowserAction,
> extends ClientMethods<Id, Action> {}

// @lat: [[billingApi#Client commands]]
export function createSynzaClient<Billing extends Server = Server>(options?: {
  readonly baseURL?: string;
}): SynzaClient<Billing["options"]["plans"][number]["id"], ActionFor<Billing>>;
export function createSynzaClient({
  baseURL = "/synza",
}: { readonly baseURL?: string } = {}): SynzaClient {
  const root = clientRoot(baseURL);
  // Object.fromEntries loses the relation between each action and its handler.
  return Object.fromEntries(
    Object.values(commands).map((command) => [
      command.action,
      (input: object) => send(root, command, input),
    ]),
  ) as ClientMethods<string, BrowserAction>;
}

function clientRoot(base: string) {
  if (
    typeof base !== "string" ||
    /[\s\p{Cc}\\?#]/u.test(base) ||
    /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(base)
  )
    throw new TypeError("Invalid Synza baseURL");

  const relative = base.startsWith("/") && !base.startsWith("//");
  if (!relative && !isAbsoluteRoot(base)) throw new TypeError("Invalid Synza baseURL");

  // A document can set a cross-origin <base>. Relative roots belong to the frontend.
  const origin = relative ? (globalThis.location?.origin ?? "") : "";
  return origin + base.replace(/\/+$/, "");
}

function isAbsoluteRoot(base: string) {
  return /^https?:\/\/[^/@]+(?:\/|$)/i.test(base) && URL.canParse(base);
}

async function send<A extends keyof Requests>(
  root: string,
  command: BrowserCommand<A>,
  input: object,
): Promise<Results<BrowserAction>[A]> {
  if (!input || typeof input !== "object" || "customerId" in input || "toJSON" in input)
    throw new SynzaError("INVALID_INPUT");

  let body: string;
  try {
    body = JSON.stringify(input);
  } catch {
    throw new SynzaError("INVALID_INPUT");
  }

  let response: Response;
  try {
    response = await fetch(root + command.path, {
      method: "POST",
      credentials: "include",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body,
    });
  } catch {
    throw new SynzaError("TRANSPORT_ERROR");
  }

  const { status } = response;
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new SynzaError("RESPONSE_ERROR", status);
  }

  if (status === 200 && command.accepts(value)) return value;
  if (
    record(value) &&
    isServerCode(value.code) &&
    errors[value.code].status === status &&
    typeof value.message === "string"
  )
    throw new SynzaError(value.code);
  throw new SynzaError("RESPONSE_ERROR", status);
}
