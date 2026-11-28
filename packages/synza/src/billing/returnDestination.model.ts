import { Option, Schema } from "effect";
import { SynzaError } from "../error/synzaError.ts";

const decodeUrl = Schema.decodeUnknownOption(Schema.URLFromString);
const invalidDestination = () =>
  new SynzaError({ code: "INVALID_INPUT", message: "Invalid return destination." });

// @lat: [[billingApi#Return destinations]]
// Check raw text before URL parsing discards controls or normalizes backslashes.
function absoluteDestination(value: string): URL {
  if (value.trim() !== value || /[\p{Cc}\\]/u.test(value)) throw invalidDestination();
  const parsed = decodeUrl(value);
  if (Option.isNone(parsed)) {
    throw new SynzaError({ code: "INVALID_INPUT", message: "An absolute URL is required." });
  }
  const url = parsed.value;
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (
    url.username !== "" ||
    url.password !== "" ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
  ) {
    throw invalidDestination();
  }
  return url;
}

export function approveReturnDestination(value: string, approvedReturnOrigins: readonly string[]) {
  const url = absoluteDestination(value);
  if (!approvedReturnOrigins.includes(url.origin)) {
    throw new SynzaError({ code: "FORBIDDEN", message: "Return destination is not approved." });
  }
  return url.href;
}

export function resolveReturnDestination(
  value: string,
  returnUrlBase: string | undefined,
  approvedReturnOrigins: readonly string[],
) {
  if (value.trim() !== value || /[\p{Cc}\\]/u.test(value) || value.startsWith("//")) {
    throw invalidDestination();
  }
  if (value.startsWith("/")) {
    if (returnUrlBase === undefined) {
      throw new SynzaError({ code: "INVALID_INPUT", message: "A frontend base is required." });
    }
    return approveReturnDestination(
      new URL(value, absoluteDestination(returnUrlBase)).href,
      approvedReturnOrigins,
    );
  }
  return approveReturnDestination(value, approvedReturnOrigins);
}
