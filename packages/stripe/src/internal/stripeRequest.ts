// @lat: [[stripe#Integration scope and API version]]
// Pin Synza's request API version without changing the supplied client's defaults.
export const stripeApiVersion = "2026-10-28.endive";

// @lat: [[stripe#Remote execution and local acceptance]]
// Apply Catalog retries per request, without changing the host client or sharing write keys.
export const catalogRequestOptions = {
  apiVersion: stripeApiVersion,
  maxNetworkRetries: 3,
} as const;
