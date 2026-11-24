import type { BillingHttpHandler } from "#synza/http/billing.handler.ts";
import type { SynzaError } from "synza/effect";

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Contract only. After admission, verify the raw-body signature, destination,
// and pinned API version. Derive recovery input locally; await receiveWebhookEvent.
// HTTP 200 confirms durable receipt, not processing. Receipt uncertainty is 5xx;
// processor outage is 503.
// No preparatory Stripe calls. Recovery input covers current-lifecycle updates
// and explicit scheduled-Free updates/deletions, not the complete event list.
export type StripeWebhookIngress<E = SynzaError, R = never> = BillingHttpHandler<E, R>;
