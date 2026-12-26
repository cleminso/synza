# Webhook delivery

Synza development tools use normal signed webhook ingress. They require no Synza-operated service. [[cli#Listener configuration]] defines setup and shutdown.

## Contents

Choose continuous forwarding or one retrieved event.

- [Local listening](#local-listening)
- [Local test replay](#local-test-replay)
- [Transport scenarios](#transport-scenarios)

## Local listening

`listen` uses Stripe CLI to forward new [[webhook#Supported events]] from the configured test account. It does not register endpoints, retain deliveries, recover missed events or retry failures.

Verify the account and test mode with the same test key used for forwarding. Exclude connected accounts. Keep credentials out of arguments and diagnostics. Accept only literal HTTP loopback destinations without URL credentials, queries, fragments or redirects.

Stripe CLI uses the account's default snapshot version. It cannot select the exact [[stripe#Integration scope and API version|Synza pin]]. Use a compatible sandbox. [[webhookProcessing#Delivery verification]] rejects incompatible snapshots. Starting the listener does not prove compatibility or delivery.

## Local test replay

`replay` retrieves one original test or sandbox event and sends a freshly signed delivery through normal local HTTP ingress.

Stripe [retrieves events](https://docs.stripe.com/api/events/retrieve) created within the last 30 days.

Require explicit confirmation, development or test execution, a test API credential, and the configured local signing secret. Retrieve the event from the authenticated destination. Verify event identity, account, test mode, and supported snapshot version before signing.

Preserve the original event ID, business snapshot, and request identity. For an omitted or null account, bind a copied envelope to the authenticated account. Do not mutate the retrieved event or relabel an incompatible snapshot version.

Sign one serialization and send those exact bytes. Accept only literal HTTP loopback destinations without URL credentials, queries, fragments, or redirects. Keep credentials in the environment, not command arguments or diagnostics. Do not print response bodies.

Limit the wait for local acknowledgment. On timeout, report an unknown outcome. Do not retry automatically.

Authenticated provider retrieval establishes origin for this path; a fresh local signature alone does not. A stale original signature is not reused, and normal ingress timestamp validation remains enabled.

Local test replay cannot deliver live events or recover production processing. [[webhook#Duplicates, ordering, and retries]] defines acknowledgment. Acknowledgment does not prove activation.

## Transport scenarios

These cases protect test isolation and normal billing acceptance.

| Scenario | Required observation |
| --- | --- |
| Stripe CLI forwards a snapshot with the wrong version or signature | Reject it before receipt creation. |
| A listener stops and starts again | Do not promise collection or catch-up across the interruption. |
| A completed event arrives again | Verify the delivery. Repeat no accepted billing effects. |
| Local test replay retrieves a live, foreign, or incompatible event | Send no request. |
| The local replay destination redirects | Follow no redirect and report no success. The response proves no absence of accepted work at the original destination. |
