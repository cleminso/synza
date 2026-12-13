# Webhook delivery

How do hosts receive, forward, and retry webhook deliveries?

The optional relay retains Stripe events for local delivery. Test replay retrieves one original test event. Both paths use signed webhook ingress.

## Contents

Use hosted delivery for retained and new events, or local test replay for one retrieved event.

- [Hosted delivery](#hosted-delivery)
- [Stored delivery authentication](#stored-delivery-authentication)
- [Delivery results and replay](#delivery-results-and-replay)
- [Local test replay](#local-test-replay)
- [Transport scenarios](#transport-scenarios)

## Hosted delivery

The hosted relay retains Stripe deliveries while the listener is offline. Forwarding is optional and is not a billing-runtime prerequisite.

`listen` uses a persistent device token to find or create its authorized relay for the configured Stripe account and mode. [[cli#Listener configuration]] owns endpoint setup, credentials, and shutdown.

```text
Stripe → hosted relay → WebSocket → listener
Listener → signed billing.handler Request (default)
Listener → signed HTTP request to the host route (--forward-to)
```

Default delivery invokes the configured Synza handler without a local HTTP server. `--forward-to` selects HTTP forwarding. Both paths use normal signed ingress.

The relay retains authenticated deliveries before acknowledging Stripe. Failed or uncertain retention receives no successful acknowledgment. Collection continues while the listener is stopped.

Disclose finite retention and capacity limits, including their effect on undelivered records. Expose expiration or capacity loss without reporting delivery success. Replay after expiry is not promised. Relay retention does not authorize deletion of independent business deduplication evidence.

Stripe CLI forwarding and Stripe-history catch-up do not replace this workflow. History catch-up may supplement relay delivery.

## Stored delivery authentication

The relay authenticates Stripe origin at intake and protects that evidence until delivery.

Before accepting replayable work, verify Stripe's signature over the exact received body bytes with the dedicated endpoint secret and normal timestamp validation. Failed verification creates no replayable delivery.

Retain the verified bytes and their binding to event identity, endpoint, Stripe account, and mode. Protect that evidence against unauthorized creation, replacement, or modification in storage and transport.

These bytes support relay delivery and replay. [[webhookProcessing#Retention and removal]] separately owns receipt payloads for diagnosis. Event JSON does not preserve the original signed request bytes.

Authenticate and authorize relay reads, WebSocket connections, retry requests, and result updates for the owning device, account, and mode. Support device-token revocation. A device token authorizes relay operations; it does not prove Stripe origin or authorize creation of verification evidence.

Before dispatch, the listener authenticates the relay and checks the retained binding through an integrity-protected delivery path. Missing, inconsistent, or untrusted evidence prevents dispatch. Do not certify old unverified bytes by signing them again.

The listener signs the authenticated body bytes with a fresh timestamp and the configured destination transport secret. Normal ingress signature and timestamp checks remain enabled. A fresh local signature alone is not proof of Stripe origin.

The relay holds its dedicated Stripe endpoint secret. The listener uses a separate destination transport secret. Configure the destination handler to verify that transport secret explicitly; do not silently replace its ordinary Stripe secret.

Bind destination transport credentials exclusively to the authenticated intake account and mode. Do not reuse those credentials across scopes.

Live relay delivery requires an explicitly configured matching live destination. It does not permit arbitrary locally synthesized live events. Account, mode, payload version, provider verification, and business correlation checks remain required.

## Delivery results and replay

Replay repeats transport, not accepted billing effects.

Stream retained and new deliveries. Replay missed deliveries within retention.

Automatic failed retry selects deliveries received within the configured window whose latest failure predates listener startup. Failures during that session require explicit retry or a later start. This filter does not restrict missed-delivery replay. [[cli#Listener configuration]] owns the option and default.

`listen retry <deliveryId>` delivers one retained delivery once and records its result before exiting. Selection can include failed, uncertain, or previously successful deliveries. Unavailable or expired deliveries cannot be replayed. Preserve original event identity and authenticated content.

Record results against the specific delivery attempt. Concurrent or replaced listener sessions must not overwrite another attempt's result. A disconnect, timeout, or lost result acknowledgment can leave delivery uncertain; retry may repeat the same event.

Distinguish relay retention, destination acknowledgment, and billing outcomes. [[webhookProcessing]] owns required-work completion; transport success alone proves no activation. A processed duplicate or deliberately ignored event can also succeed.

Replay uses [[webhookProcessing#Delivery verification|normal webhook verification]] and [[webhookProcessing#Failure and continuation|processing]]. Select events under [[webhook#Supported events]].

## Local test replay

`replay` retrieves one original test or sandbox event and sends a freshly signed delivery through normal local HTTP ingress.

Stripe [retrieves events](https://docs.stripe.com/api/events/retrieve) created within the last 30 days. This limit does not govern [[webhookDelivery#Hosted delivery|relay retention]].

Require explicit confirmation, development or test execution, a test API credential, and the configured local signing secret. Retrieve the event from the authenticated destination. Verify event identity, account, test mode, and supported snapshot version before signing.

Preserve the original event ID, business snapshot, and request identity. For an omitted or null account, bind a copied envelope to the authenticated account. Do not mutate the retrieved event or relabel an incompatible snapshot version.

Sign one serialization and send those exact bytes. Accept only literal HTTP loopback destinations without URL credentials, queries, fragments, or redirects. Keep credentials in the environment, not command arguments or diagnostics. Do not print response bodies.

Authenticated provider retrieval establishes origin for this path; a fresh local signature alone does not. A stale original signature is not reused, and normal ingress timestamp validation remains enabled.

Local test replay cannot deliver live events or recover production processing. [[webhookDelivery#Delivery results and replay]] defines acknowledgment meaning and preservation of accepted effects.

## Transport scenarios

These cases protect authenticated delivery, attempt ownership, and test isolation.

| Scenario                                                           | Required observation                                                                                                             |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| The listener is offline when Stripe delivers                       | Retain authenticated deliveries within disclosed limits; claim no destination acknowledgment or billing completion.              |
| The listener reconnects with missed deliveries within retention    | Send original events through signed ingress and record attempt-specific results. Acknowledgment proves no activation.            |
| Relay intake signature or timestamp validation fails               | Retain no replayable delivery and return no successful retention acknowledgment. Re-signing cannot establish origin.             |
| Relay retention fails or its acceptance is uncertain               | Return no successful retention acknowledgment. Repeated delivery keeps its original identity.                                    |
| The original signature expires after verified intake               | Require protected intake evidence and a fresh destination signature; keep normal timestamp validation.                           |
| Stored bytes lack trusted intake evidence or their binding changes | Reject dispatch despite a valid device token or fresh local signature.                                                           |
| A foreign device, account, mode, or revoked token requests access  | Refuse unauthorized reads or mutations and mismatched delivery.                                                                  |
| Direct-handler and HTTP forwarding receive the same event          | Use signed ingress and once-only business acceptance. Direct delivery needs no local HTTP server.                                |
| Delivery acknowledgment is lost or listener sessions overlap       | Preserve attempt ownership and uncertainty; repeat no accepted effects.                                                          |
| Expiry or capacity removes a retained delivery                     | Expose loss, not success; preserve independent business deduplication evidence.                                                  |
| A failed delivery is retried                                       | Revalidate and await ordinary processing without forcing activation or accounting.                                               |
| A failed delivery succeeds on retry                                | Record the current attempt's success; the earlier failure must not prevent acknowledgment.                                       |
| Listener starts with failures inside and outside the retry window  | Automatically select only eligible recent failures. Older retained deliveries remain available for explicit retry.               |
| Automatic failed retry is disabled                                 | Continue missed and new deliveries. Explicit single-delivery retry remains available.                                            |
| A delivery fails after listener startup                            | Do not automatically retry it in that session; permit explicit retry or selection at a later start within the configured window. |
| A successful retained delivery is selected by ID                   | Deliver it once through ordinary authenticated processing. Repeat no accepted billing effects.                                   |
| Local test replay retrieves a live, foreign, or incompatible event | Send no request; keep live relay delivery separate.                                                                              |
| The local replay destination redirects                             | Follow no redirect and report no success. The response proves no absence of accepted work at the original destination.           |
