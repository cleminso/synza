/* Check where the Customer can return from hosted billing. */
import { Data, Effect, Option, Schema } from "effect";

export interface Destinations {
  readonly returnUrlBase?: string;
  readonly approvedReturnOrigins: readonly string[];
}

export interface CheckoutDestinations {
  readonly successUrl: string;
  readonly cancelUrl: string;
}

type DestinationField = keyof CheckoutDestinations | "returnUrl";

// @lat: [[billingApi#Return destinations]]
export function approvePortal(policy: Destinations, returnUrl: string | undefined) {
  return approve(policy, returnUrl ?? policy.returnUrlBase ?? "", "returnUrl");
}

// @lat: [[billingApi#Return destinations]]
export const approveCheckout = Effect.fnUntraced(function* (
  policy: Destinations,
  input: Partial<CheckoutDestinations>,
) {
  const destination = (field: keyof CheckoutDestinations) =>
    input[field] === undefined
      ? Effect.succeedNone
      : Effect.asSome(approve(policy, input[field], field));
  const successUrl = yield* destination("successUrl");
  const cancelUrl = yield* destination("cancelUrl");
  return Option.all({ successUrl, cancelUrl });
});

// @lat: [[billingApi#Return destinations]]
export const approve = Effect.fnUntraced(function* (
  policy: Destinations,
  value: string,
  field: DestinationField,
) {
  const url = parseDestination(value, policy.returnUrlBase);
  if (typeof url === "string") return yield* new InvalidDestination({ reason: url, field });
  if (!policy.approvedReturnOrigins.includes(url.origin))
    return yield* new ReturnOriginDenied({ field, origin: url.origin });
  return url.href;
});

// @lat: [[billingApi#Return destinations]]
export function destinationOrigin(value: string) {
  const url = parseDestination(value);
  return typeof url === "string" ? undefined : url.origin;
}

function parseDestination(value: string, base?: string) {
  if (!isDestination(value)) return "Destination";
  const relative = value.startsWith("/");
  if (relative && !base) return "MissingBase";
  const url = URL.parse(value, relative ? base : undefined);
  if (!url) return "Destination";
  if (url.username || url.password) return "Credentials";
  if (!isAllowedProtocol(url)) return "Protocol";
  return url;
}

const isDestination = Schema.is(Schema.Trimmed.check(Schema.isPattern(/^(?!\/\/)[^\\\p{Cc}]+$/u)));

function isAllowedProtocol(url: URL) {
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname));
}

function isLoopback(hostname: string) {
  // URL.parse already normalizes IPv4 addresses and brackets IPv6 hosts.
  return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d+){3}$/u.test(hostname);
}

class InvalidDestination extends Data.TaggedError("InvalidDestination")<{
  reason: "Destination" | "MissingBase" | "Credentials" | "Protocol";
  field: DestinationField;
}> {}
class ReturnOriginDenied extends Data.TaggedError("ReturnOriginDenied")<{
  field: DestinationField;
  origin: string;
}> {}
