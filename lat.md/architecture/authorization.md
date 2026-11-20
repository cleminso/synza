# Authorization

The host authenticates the Caller and authorizes each billing action for a Customer. Jazz identity and data permissions support this boundary; they do not replace it.

## Table of contents

Separate host action authorization, server-only billing data, and Jazz identity details.

- [Host boundary](#host-boundary)
  - [HTTP controls](#http-controls)
- [Native data access](#native-data-access)
- [Jazz identity](#jazz-identity)
- [Interface completion](#interface-completion)

## Host boundary

Customer identifies whose billing is affected. Caller identifies who requests the action. The host authenticates the caller and authorizes the action for that Customer. Caller is a request role, not a separate billing entity or identity system.

- Customer-scoped trusted calls identify the Customer without requiring a Caller object or record.
- The host checks permission for the requested action, not merely permission to select the Customer.
- A Customer ID alone, including one supplied in an HTTP body, proves no permission. Caller attribution, when needed, remains the host's responsibility.

[[billingApi#Customer resolution|Billing API]] defines Customer resolution for HTTP and server calls. The host must authorize each action before its billing effects, including Customer writes. This requires no dedicated authorization callback or write-free identification callback.

Example:

- Alice sends the request
- Acme holds the subscription
- Authorization asks: May Alice manage Acme's billing?

Here, Alice is the **caller** and Acme is the **customer**.

### HTTP controls

These controls answer different questions. API routing, cookie-request protection, action authorization, and destination approval remain separate from Jazz data permissions.

| Control | Question | Responsibility |
| --- | --- | --- |
| `baseURL` | Where does the request go? | Host interfaces owns client routing and mounting. |
| Authentication | Who sent it? | The host validates caller identity. |
| Authorization | May they change this Customer's billing? | The host authorizes each action. |
| CORS | May browser code from another origin read the response? | The host configures explicit allowed origins, credential support, and preflight responses. Synza adds no CORS handling. |
| CSRF protection | Is this cookie-authenticated mutation an intended request? | Synza checks Origin on cookie-bearing billing mutations under the rule below. |
| Return-URL validation | Where may payment navigation send the user? | The host approves destinations under Host interfaces. |

CORS alone is not authorization or complete CSRF protection. Cookies can accompany some unwanted requests, so cookie-authenticated mutations need protection. Jazz permissions replace none of these HTTP controls.

[[billingApi#Client commands|Billing API]] owns client routing, mounting, and credential transmission.

Before Customer writes or provider effects, Synza requires a valid Origin on cookie-bearing billing mutations. Allow the API request's own origin or an explicitly host-approved request origin. Reject missing, malformed, and `null` Origin values; do not fall back to Referer. The host must ensure that the request URL presented to Synza reflects the intended API origin.

Origin approval grants no billing permission and does not select a frontend base or approve a return destination. [[billingApi#Return destinations|Billing API]] owns frontend-base selection, destination approval, and captured destinations for retries. These HTTP rules are agreed contracts, not verified implementation behavior.

Webhooks do not use the browser Origin gate. Keep [[stripeExecution#Processing and recovery decisions|signature verification and confirmed durable receipt before acknowledgment]] unchanged. Jazz permissions do not replace either boundary.

## Native data access

Billing database access is server-only in both Jazz management modes. The command client does not grant native browser access.

- Host-managed backends may query composed billing tables. Backend-authority queries and server-side Synza reads trust the calling application; Synza does not add Caller, role, or tenant permission checks to them.
- When exposing results to untrusted clients, the host owns access control and the response shape. Return only data the recipient may receive; no separate filtering stage is required when the result is already appropriate.
- Generated billing permissions deny every direct client read, insert, update, and delete on every billing table, including related accounting, provider, operation, and recovery records. Host-managed composition must preserve these denials.
- Keep billing mutations behind authorized Synza workflows. Browser billing commands still use `billing.handler(request)` under the existing host boundary; server-only storage does not remove that command surface.
- No native-read allowlist, Customer-read condition, role mapping, or separate authorization system is added. A billing command client needs no native read hooks or browser `/jazz` connection.

Host application tables can retain their own client permissions. Composing them with billing tables does not make billing data client-readable.

Protect every added billing table with the same deny rules. Complete app and permission generation follows [[setup#Integration configuration and lifecycle#Host-managed generation|Host generation]]. Jazz's Better Auth adapter uses this server-side storage boundary for its generated auth tables; Synza applies it to billing tables.

Trusted Jazz clients using generated permissions can reject `forUser()` with `bundle_mismatch` when their bundle differs from the main backend's. Use matching generated artifacts. Treat mismatch as a configuration failure; do not fall back to backend-authority reads. Bundle checks require main-backend support; compiled-policy clients do not provide this check.

Evidence: Jazz's [bundle and claims behavior](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/CHANGELOG.md) documents permission-bundle checks and preservation of each user handle's claims on transaction writes. Neither mechanism replaces host action authorization.

## Jazz identity

Jazz distinguishes host identity from the account admitted by its registry. The `session` values below are permission-policy values, not client-hook return fields.

For host-authenticated sessions:

| Value | Meaning |
| --- | --- |
| `authenticate(request).userId` | Stable external ID supplied by the host's authentication system. |
| `session.identity.subject` | That external ID for a host-authenticated session. The issuer is also part of the identity. |
| `session.user` | Jazz account UUID, shared by identities linked to that account; it can be null for sessions without an account. |
| `session.claims` | Host-authenticated context available to permission policies, not a permission grant by itself. |

`jazz.accountFor(request)` resolves an existing account UUID without creating one. It returns null for a signed-out caller or an identity with no account; lookup failures remain errors.

The account UUID remains stable while its registry assignment is preserved. A fresh registry need not assign the same UUID. Guest identity subjects are not host user IDs.

These values do not automatically identify the affected Customer or authorize a billing action. Request-user access enforces Jazz permissions; backend authority and caller attribution do not substitute for action authorization.

Jazz data-session authentication does not select the Customer for Synza billing endpoints.

Evidence: Jazz's [backend interface](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/src/backend/create-jazz.ts) exposes `accountFor(request)`. Client session hooks do not change these identity or authorization responsibilities.

## Interface completion

Complete generated permissions and host callback types without changing the server-only data boundary or adding a second identity system.

[[billingApi#Interface completion|Billing API]] owns callback types; [[setup#Interface completion|Setup and lifecycle]] owns generation wiring. [[customers#Public Customer ID|Customers]] owns ID scope and validation; [[customers#Removal|removal]] defines lifecycle restrictions and deletion. These rules add no identity or authorization service.
