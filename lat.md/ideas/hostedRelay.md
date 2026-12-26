# Hosted webhook relay

Deferred. The relay would retain webhooks while listeners are offline. The host processes billing. [[webhookDelivery]] and [[cli#Commands]] define current support.

## Contents

The proposal covers hosted delivery and retry.

- [Why defer hosting](#why-defer-hosting)
- [Implementation evidence](#implementation-evidence)
- [Proposed commands](#proposed-commands)
- [Registration and credentials](#registration-and-credentials)
- [Delivery and retry](#delivery-and-retry)
- [Acceptance scenarios](#acceptance-scenarios)

## Why defer hosting

Synza development tools must work without a Synza-operated service.

[[webhookDelivery#Local listening]] forwards new test events. [[webhookDelivery#Local test replay]] retrieves one compatible event by ID, not the original HTTP request or local attempt history.

Stripe delivers production events to the host. Testing [[webhookProcessing]] with duplicate, late or interrupted deliveries requires no relay. Neither do direct handler calls or running the listener with an application.

Reconsider hosting for automatic recovery of missed requests or retained attempt history. Operating costs include payload and secret protection, tenant isolation, deletion, capacity limits, availability and incident response. No platform or storage engine is selected.

## Implementation evidence

Published code and documentation do not verify deployed availability or retention.

| Product | Findings |
| --- | --- |
| PayKit | The [listener](https://github.com/getpaykit/paykit/blob/c7572ff7/packages/paykit/src/cli/commands/listen.ts) registers a tunnel. A [Worker](https://github.com/getpaykit/paykit/blob/c7572ff7/apps/wh/src/index.ts#L410-L433) stores requests in D1 without first verifying Stripe signatures. A [Durable Object](https://github.com/getpaykit/paykit/blob/c7572ff7/apps/wh/src/tunnel-object.ts) streams [pending deliveries](https://github.com/getpaykit/paykit/commit/79c40bc4b). The [billing service](https://github.com/getpaykit/paykit/blob/c7572ff7/packages/paykit/src/webhook/webhook.service.ts) handles duplicates. |
| Better Auth | The host [verifies Stripe requests](https://github.com/better-auth/better-auth/blob/7c1e9f9e/packages/stripe/src/routes.ts#L1998-L2048). [Local forwarding](https://github.com/better-auth/better-auth/blob/7c1e9f9e/docs/content/docs/plugins/stripe.mdx#L1131) uses Stripe CLI. |
| Autumn | The [hosted service](https://docs.useautumn.com/documentation/concepts/stripe) manages Stripe endpoints and [processes billing events](https://github.com/airandopal/useautumn-autumn/blob/a692c1af/server/src/external/stripe/runStripeWebhookHandlers.ts) (source mirror). [Application webhooks](https://docs.useautumn.com/documentation/webhooks) are optional. |
| Stripe CLI | The [listener](https://github.com/stripe/stripe-cli/blob/v1.57.0/pkg/cmd/listen.go) filters events. Only the account default or latest version is available. The [proxy](https://github.com/stripe/stripe-cli/blob/v1.57.0/pkg/proxy/webhook_event_processor.go) acknowledges receipt before forwarding. This proves neither processing nor retention. |

Use a sandbox compatible with [[stripe#Integration scope and API version]]. Stripe [retries delivery](https://docs.stripe.com/webhooks#automatic-retries) to registered destinations. [Event history](https://docs.stripe.com/api/events/retrieve) cannot replace authenticated request bytes.

## Proposed commands

Hosted commands require explicit opt-in. How to distinguish hosted and local `listen --forward-to` remains open.

| Candidate | Intended result |
| --- | --- |
| `synza listen` | Start collection. Send missed and new events to `billing.handler` directly or over HTTP with `--forward-to`. |
| `synza listen enable` | Start collection and exit without listening or delivering. |
| `synza listen disable` | Disable collection and try to delete the dedicated Stripe endpoint. Report both results. |
| `synza listen retry <deliveryId>` | Deliver one retained request once by either route. Record the result before exit. |
| `synza listen -- <command...>` | Run both processes. When either exits, stop the other. Use HTTP to avoid opening the application's SQLite directory twice. |

On shutdown, close the stream and stop new dispatch. Wait for active attempts before closing listener-owned resources. Leave supplied instances, collection and the endpoint active.

## Registration and credentials

A device token authorizes access. It does not prove Stripe origin.

- Verify the Stripe account and mode. Reuse a protected, revocable device token to find or create the relay. Restrict reads, WebSocket connections, retries and result updates to that device, account and mode.
- Manage only the relay's dedicated endpoint. Pin the snapshot version at creation. Update the URL and [[webhook#Supported events]] in place. Replace the endpoint if the pin changes.
- The relay holds the [creation-only endpoint secret](https://docs.stripe.com/api/webhook_endpoints/object). Block reuse until the operator restores a missing secret. Show it only in explicit configuration output. Do not retain an API key for forwarding.
- Explicitly configure the handler with a separate destination secret per account and mode. Preserve its ordinary Stripe secret.

Open: who authorizes enrollment and verifies the device, account, mode and endpoint binding? Local account checks alone are insufficient.

## Delivery and retry

Retention, destination acknowledgment and [[webhookProcessing#Receipt and effect acceptance|billing completion]] are separate outcomes.

1. Verify Stripe's signature over the original bytes and check the timestamp. Prevent unauthorized creation or modification of the bytes and their binding to the event ID, endpoint, account and mode. Retain them before acknowledging Stripe.
2. Stream retained and new requests over an authenticated WebSocket. Verify the relay and binding before dispatch.
3. Sign the unchanged bytes with a fresh timestamp and the destination secret. Keep [[webhookProcessing#Delivery verification]] and provider correlation checks.
4. Record results per attempt. Timeouts, disconnects and lost acknowledgments can leave outcomes uncertain. Retries must not repeat accepted effects.

`--retry <window>` defaults to `5m`. At startup, retry failures only for deliveries received within the window whose latest failure predates startup. `0` or `none` disables automatic retries of failures. The window does not limit missed deliveries or explicit retries within retention.

Disclose retention and capacity limits and their effect on undelivered requests. Limits and automatic retry of uncertain attempts remain open.

## Acceptance scenarios

These scenarios apply to the proposed relay only.

| Scenario | Required observation |
| --- | --- |
| Reconnect with the same device, account and mode | Reuse the authorized relay and compatible endpoint with its secret. Deliver events retained while offline. |
| Intake signature or timestamp is invalid | Create no replayable delivery. Do not acknowledge success. |
| Retention fails or its result is uncertain | Do not acknowledge success. Preserve event identity on redelivery. |
| Original signature ages after verified intake | Accept only protected intake evidence. Use a fresh destination signature and normal timestamp validation. |
| Evidence is missing, altered or bound to another scope | Refuse dispatch even with a valid token or fresh signature. |
| A foreign device, account, mode or revoked token requests access | Refuse reads and mutations. |
| A live delivery is requested | Require an explicitly configured matching live destination. Reject synthesized live events. Local test replay remains test-only. |
| Direct and HTTP deliveries overlap or repeat | Use signed ingress. Accept effects once. Ignored events and completed duplicates can succeed without activation. |
| Sessions overlap or a result acknowledgment is lost | Preserve attempt ownership and uncertainty. A stale result cannot overwrite another attempt. |
| Failures span the startup window | Retry only eligible failures. Current-session failures require explicit retry or a later eligible start. |
| Automatic retry is disabled | Continue missed and new deliveries. Permit explicit retry. |
| Explicit retry selects a failed, uncertain or successful delivery | Preserve identity and content. Await normal processing once. Record the result independently of earlier failures. |
| Expiry or capacity removes a request | Report loss, not success. Refuse replay. Preserve billing receipts and financial evidence. |
| Either process exits during combined execution | Stop the peer and follow listener shutdown rules. Leave collection active. |
| Disable succeeds but endpoint deletion fails or is uncertain | Report partial success. Do not claim Stripe stopped delivery. |
