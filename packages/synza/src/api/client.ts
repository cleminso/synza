/* Send authorized browser commands without loading Synza server configuration. */
import type { PaymentProvider } from "#setup/provider.ts";

import type { BrowserAction } from "./actions.ts";
import { cancel, purchase, resume, subscribe } from "./commands.ts";
import type { BrowserCommand, Requests, Results } from "./commands.ts";
import { errors, isServerCode, SynzaError } from "./error.ts";
import { record } from "./validation.ts";

export { SynzaError, type SynzaErrorCode } from "./error.ts";

type Server = { readonly options: { readonly plans: readonly { readonly id: string }[] } };
type Selection<Id extends string> = { readonly planId: Id };
type Subscription<Id extends string> = Omit<Requests["subscribe"], "planId" | "customerId"> &
  Selection<Id>;
type Purchase<Id extends string> = Omit<
  Requests["purchase"],
  "customerId" | "planId" | "purchaseId"
> &
  (
    | (Selection<Id> & { readonly purchaseId?: never })
    | {
        readonly purchaseId: string;
        readonly planId?: never;
        readonly requestId?: never;
        readonly quantity?: never;
      }
  );

type ActionFor<B extends Server> = B["options"] extends {
  readonly provider: PaymentProvider<infer Action>;
}
  ? Extract<BrowserAction, Action>
  : BrowserAction;

export interface SynzaClient<
  Id extends string = string,
  Action extends BrowserAction = BrowserAction,
> {
  readonly subscribe: (input: Subscription<Id>) => Promise<Results<Action>["subscribe"]>;
  readonly cancel: (input: Selection<Id>) => Promise<Results<Action>["cancel"]>;
  readonly resume: (input: Selection<Id>) => Promise<Results<Action>["resume"]>;
  readonly purchase: (input: Purchase<Id>) => Promise<Results<Action>["purchase"]>;
}

// @lat: [[billingApi#Client commands]]
export function createSynzaClient<Billing extends Server = Server>(options?: {
  readonly baseURL?: string;
}): SynzaClient<Billing["options"]["plans"][number]["id"], ActionFor<Billing>>;
export function createSynzaClient({
  baseURL = "/synza",
}: { readonly baseURL?: string } = {}): SynzaClient {
  const root = clientRoot(baseURL);
  return {
    subscribe: (input) => send(root, subscribe, input),
    cancel: (input) => send(root, cancel, input),
    resume: (input) => send(root, resume, input),
    purchase: (input) => send(root, purchase, input),
  };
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
  input: Omit<Requests[NoInfer<A>], "customerId">,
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
