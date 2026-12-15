/* Pin Stripe requests and webhook snapshots to the same API version. */
import type Stripe from "stripe";

// @lat: [[stripe#Integration scope and API version]]
export const apiVersion = "2026-11-18.endive";
export const options = { apiVersion, maxNetworkRetries: 1 } satisfies Stripe.RequestOptions;
