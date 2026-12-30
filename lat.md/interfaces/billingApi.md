# Calling Synza

How does the host call Synza through server, Effect, and HTTP interfaces?

## Contents

Use the operation's guide for its inputs, results, and business rules. This reference owns shared calling conventions.

- [Operation owners](#operation-owners)
- [Execution surfaces](#execution-surfaces)
- [Client commands](#client-commands)
- [Customer resolution](#customer-resolution)
- [Return destinations](#return-destinations)
- [Financial query pagination](#financial-query-pagination)
- [Shared representations](#shared-representations)
- [Shared errors](#shared-errors)

## Operation owners

Each host task owns its methods and result shapes.

| Host task                                       | Contract                                                                                    |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Create, update, read, or delete Customers       | [[customer]]                                                                                |
| Start, change, cancel, or resume a subscription | [[subscription]]                                                                            |
| Buy a one-time Plan or read purchases           | [[purchase]]                                                                                |
| Check access or report usage                    | [[entitlement]]                                                                             |
| Read invoices                                   | [[invoice]]                                                                                 |
| Inspect retained commercial history             | [[activity#Activity inspection]]                                                            |
| List saved payment methods                      | [[customer#List payment methods]]                                                           |
| Add a payment method or select a default        | [[customer#Prepare a payment method]], [[customer#Set the Customer default payment method]] |
| Open provider self-service                      | [[openCustomerPortal]]                                                                      |
| Process webhooks or register host handlers      | [[webhook]]                                                                                 |

Trusted `subscribe`, `cancel`, `resume`, `purchase`, `customerPortal`, `check`, and `report` calls require an existing Customer and an explicit authorized `customerId`.

For [[entitlement#Check Feature access|Check and Report]], a missing Customer is `NOT_FOUND`. An unknown Feature is `INVALID_INPUT`.

Use the assigned paid `planId` without a cycle for both commands. See [[subscription#Subscription command decisions]].

| Command  | Effect                             | Success                   |
| -------- | ---------------------------------- | ------------------------- |
| `cancel` | Request End                        | `{ status: "scheduled" }` |
| `resume` | Withdraw End or a scheduled Change | `{ status: "accepted" }`  |

## Execution surfaces

The package root exposes Promise methods; `synza/effect` exposes the same methods as Effects. Both use the same inputs, results, validation, decisions, and acceptance rules.

The root `createSynza` returns synchronously. Execute Effect creation in the host runtime and scope. Both surfaces follow [[runtime#Runtime lifetime]]. Await Promise calls or compose Effect calls without wrapping a Promise inside Effect code.

The Promise surface runs shared Effect operations. It preserves `SynzaError` meanings and sanitizes unexpected failures. An accepted result requires [[storage#Jazz transaction acceptance|authority acceptance]] on either surface. Host authorization remains unchanged.

Configured instances use the same contracts in both Jazz management modes. Use named package APIs, not internal runtime bindings.

## Client commands

The `synza/client` browser SDK sends billing mutations over HTTP. It needs neither server configuration, a Jazz connection, nor an Effect runtime.

```ts
import { createSynzaClient } from "synza/client";

const billingClient = createSynzaClient({ baseURL: "/synza" });
```

Call the command for the selected action:

```ts
await billingClient.subscribe({
  planId: "go",
  interval: "month",
  successUrl,
  cancelUrl,
});
```

Request cancellation or withdraw confirmed future intent:

```ts
await billingClient.cancel({ planId: "go" });
```

```ts
await billingClient.resume({ planId: "go" });
```

Other billing commands:

```ts
await billingClient.purchase({ planId: "credit_pack", successUrl, cancelUrl });
```

```ts
await billingClient.customerPortal({ returnUrl });
```

Inputs omit `customerId`; the host resolves it. Destinations follow [[billingApi#Return destinations]]. `subscribe` accepts `interval` and `intervalCount`, not `timing`. Core selects [[subscription#Change a Plan#Change timing|when the change applies]].

Use `createSynzaClient<typeof billing>()` for Plan inference with an `import type` server import. Browser execution must not load server initialization. An unparameterized client accepts string identifiers.

The server type also narrows supported payment actions. HTTP and the client check the same public result shape. A new browser action format requires a built-in check, not host registration. The server also checks the configured provider schema.

`typeof billing` is erased at runtime. Ship compatible clients before returning a new action. Test valid and invalid results on both surfaces. Keep server schemas, Effect and Jazz out of the browser bundle. Separate decoders previously disagreed on blank secrets and extra fields. The tested JSON Schema conversion also lost these checks.

| Concern     | Contract                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| API root    | `baseURL` defaults to `/synza` on the frontend origin. Append `/api` for commands. An absolute root supports a separate API origin.                    |
| Mounting    | Server `basePath` defaults to `/synza` and matches the client root path. Forward the original path to `billing.handler(request)` without stripping it. |
| Credentials | Native `fetch` sends `credentials: "include"`. The host configures authentication cookies; browser policy can still prevent delivery.                  |
| Navigation  | Return decoded results. The caller performs navigation; a URL or provider-page return proves no activation.                                            |
| Reads       | Billing data stays server-side. This client exposes commands, not database access or read hooks.                                                       |

Reject client roots with queries, fragments, credentials, whitespace, controls, backslashes, protocol-relative forms, or unsupported schemes. Remove trailing slashes.

| Surface              | Method | Default path                         |
| -------------------- | ------ | ------------------------------------ |
| Subscribe            | POST   | `/synza/api/subscribe`               |
| Cancel               | POST   | `/synza/api/cancel`                  |
| Resume               | POST   | `/synza/api/resume`                  |
| One-time purchase    | POST   | `/synza/api/purchase`                |
| Add payment method   | POST   | `/synza/api/addPaymentMethod`        |
| Set Customer default | POST   | `/synza/api/setDefaultPaymentMethod` |
| Customer portal      | POST   | `/synza/api/customerPortal`          |
| Stripe webhook       | POST   | `/synza/webhook`                     |

All routes use `billing.handler(request)` with the configured root. The host handles CORS preflight. [[authorization]] owns request-origin and cookie-request controls, separately from return destinations.

The SDK returns Promise results and throws decoded HTTP errors. Do not automatically retry browser mutations. Network failure, timeout, or abort without a reliable response produces `TRANSPORT_ERROR` without an invented HTTP status. An unreadable or invalid response produces `RESPONSE_ERROR`, retaining any received status.

Neither failure proves rollback or success. Follow [[purchase#Handle uncertain payment]] for a lost Purchase response. Internal provider retries are separate. `subscribe` selects a logical Plan, not a historical version or reactive Jazz subscription.

## Customer resolution

HTTP identification resolves and authorizes the Customer. Trusted server calls bypass it and trust the calling application.

| Entry point                 | Obligation                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Trusted server call         | Supply the authorized explicit Customer ID.                                                                                         |
| Customer HTTP command       | Configure `identify`; authenticate, resolve the Customer, and authorize the requested action. Missing configuration rejects access. |
| Host route or server action | Complete authentication, resolution, and authorization before calling Synza.                                                        |
| Job or webhook              | Use a trusted explicit ID or verified stored provider association; no request-identification callback is required.                  |

`identify` receives the incoming `request`, action (`subscribe`, `cancel`, `resume`, `purchase`, `addPaymentMethod`, `setDefaultPaymentMethod`, or `customerPortal`), and validated input. Parse JSON once; the callback must not reread the consumed body. It returns the Customer ID and optional [[customer#Customer summaries|profile]], synchronously or by Promise, or null.

Changes that `identify` makes to its input do not change the validated command. Apply [[authorization#Host boundary]] to the actual transition. Authorize Cancel and Resume independently. An allowed `subscribe` request cannot bypass a denied cancellation.

| Request                                                            | Required `identify` actions                              |
| ------------------------------------------------------------------ | -------------------------------------------------------- |
| Cancel, including replacement of a scheduled Change                | `cancel` only                                            |
| Select Free from paid, including replacement of a scheduled Change | `subscribe` → `cancel`                                   |
| Direct scheduled replacement of End or a Change                    | `subscribe` → `resume` authorization within this request |

The second callback uses the assigned paid `planId` and must identify the same Customer. Only the first supplies the profile and authorizes setup. Additional authorization does not execute Resume. Conflicting immediate upgrades require explicit [[subscription#Subscription command decisions|Resume]].

Return null for `UNAUTHENTICATED`; deny an action with `SynzaError` code `FORBIDDEN`. Unexpected callback failures become safe `INTERNAL_ERROR` responses.

Apply [[customer#Identify HTTP requests|first-use and profile refresh rules]] after initial authorization and before commercial execution. Follow [[authorization#Host boundary|host ID stability]] and [[customerLifecycle|native ownership]] rules. [[customer#Customer identity]] defines ID validation.

## Return destinations

The host approves a frontend base and destination origins. The API root, request Origin, and Referer do not select that base or authorize navigation.

Configured instances use `returnUrlBase` and `trustedReturnOrigins`. Accept approved absolute URLs or root-relative paths. Resolve a root-relative path against the explicitly selected approved frontend base. Without a base, require absolute URLs, including for trusted server calls.

Require HTTPS, except HTTP for loopback development. Reject credentials, controls, unsupported schemes, `//` forms, and backslash variants. Resolve, validate, and approve effective destination origins before Customer writes or provider work.

[[stripe#Payment route selection]] owns when Checkout requires `successUrl` and `cancelUrl`. No Checkout destinations are required for an operation that cannot use Checkout. Supplied destinations still require validation and approval even when unused.

Portal calls use the supplied `returnUrl`. If omitted, use the complete `returnUrlBase`, including its path. Reject a missing, invalid or unapproved destination. Do not replace a rejected override with the default.

Pass approved absolute destinations to Stripe. New `successUrl` or `cancelUrl` inputs do not change an existing Session. See [[stripe#Operation identity and correlation]] for Checkout attribution.

Reauthorize destinations under current policy before returning existing navigation. Refuse navigation if approval is lost. Payment processing adds no navigation-policy gate.

## Financial query pagination

`listInvoices`, `listPaymentMethods` and `listPurchases` share pagination inputs and page results.

On both [[billingApi#Execution surfaces]], the host [[authorization#Native data access|authorizes reads and controls which results clients receive]].

- `limit` defaults to `50` and must be a positive safe integer.
- `offset` defaults to `0` and must be a non-negative safe integer.
- Return `{ data, total, hasMore, limit, offset }`. `total` counts matching local records before pagination.
- No matches return `data: []`, `total: 0`, and `hasMore: false`. An offset beyond the last page returns empty data with the actual total.

Pagination reads accepted local state; it does not freeze that state across calls. [[invoice#List invoices]], [[customer#List payment methods]] and [[purchase#Read purchases]] define Customer scope, ordering, and visible records.

## Shared representations

Server results preserve native types. Hosts own JSON encoding for their own routes.

Synza validates browser command results against the public response shape before sending them. Invalid output returns a safe `INTERNAL_ERROR`. Never expose internal fields or repeat billing to repair a response. A response failure does not undo acceptance.

Validate and serialize the same snapshot so getters cannot change the result. Distinguish omission from an invalid present field. Check exact keys, status combinations, UUIDs and safe integers where specified. The SDK accepts success only with HTTP 200 and a valid body.

Return financial query amounts and allowance quantities as native `bigint` without server-side conversion.

For [[subscription#Subscription results]], `paymentUrl` carries verified Checkout or hosted Invoice navigation; otherwise it is null. The optional interaction summary includes `invoiceId`, `currency`, `status`, nullable `hostedUrl` and safe-integer `totalAmount` in minor units. If any required field is missing or unsafe, omit the summary and keep the continuation.

For subscriptions and purchases, `interaction_required` means the Customer can continue the original payment under the authorized requirements. Supply a usable hosted URL or `requiredAction`. The provider defines the action type. `@synza/stripe` exports this action for Stripe SDK authentication:

```ts
type StripeAuthenticationAction = {
  readonly type: "use_stripe_sdk";
  readonly paymentIntentId: string;
  readonly clientSecret: string;
};
```

For `interaction_required`, a null `paymentUrl` selects the direct action. Do not combine it with a hosted URL. Stripe requires a nonblank PaymentIntent ID and client secret, without extra fields. The host presents the interaction and loads Stripe.js if needed. Synza verifies the payment outcome. Completing the UI does not grant access.

Return a [PaymentIntent client secret](https://docs.stripe.com/api/payment_intents/object#payment_intent_object-client_secret) only when needed by the authorized Customer for this payment. Do not put it in logs, activity, errors, or URLs. An action type or payment ID alone is not a usable continuation.

[[catalog#Register Plans]] defines configured identifier inference. Direct server calls retain string inputs for historical identifiers. Public summary types belong to `synza` and `synza/effect`. Synza adds no HTTP read endpoint or generic codec; the host controls its own routes.

## Shared errors

Promise calls reject with `SynzaError`; Effect calls fail with it; the browser SDK decodes HTTP errors into the same class.

`SynzaError` exposes stable uppercase `code`, safe `message`, and optional received HTTP `status`. No subclass hierarchy is required. HTTP error bodies have the shape `{ code: string, message: string }`. Exclude credentials, raw internal failures, and unfiltered provider errors.

The SDK identifies a server error by the code and matching HTTP status. Require a string message but display the local catalog message. `TRANSPORT_ERROR` and `RESPONSE_ERROR` are not server codes.

For [[subscription#Pending payments and unknown outcomes|Subscription commands]], return `OUTCOME_UNKNOWN` when execution or acceptance of a required effect is uncertain. An independent outstanding obligation does not make the requested outcome uncertain. Do not imply rollback, withdrawal or settlement of another obligation. A Customer summary alone cannot establish the outcome.

For example, a verified End can return `scheduled` while an Upgrade still needs payment. An unconfirmed Cancel does not establish End. See [[subscription#Subscription results]] and [[selectPlan#Commitments through interruption]].

| HTTP status | Code                     | Meaning                                                                          |
| ----------- | ------------------------ | -------------------------------------------------------------------------------- |
| 400         | `INVALID_INPUT`          | Invalid shape or value, including malformed JSON.                                |
| 401         | `UNAUTHENTICATED`        | Missing or invalid authentication.                                               |
| 402         | `PAYMENT_REQUIRED`       | Payment requires Customer action, but no usable, permitted continuation remains. |
| 403         | `FORBIDDEN`              | Action or request origin denied.                                                 |
| 404         | `NOT_FOUND`              | Unknown path or missing required resource.                                       |
| 405         | `METHOD_NOT_ALLOWED`     | Unsupported method on a known path; include `Allow: POST`.                       |
| 409         | `CONFLICT`               | Conflicting work or changed pending intent.                                      |
| 415         | `UNSUPPORTED_MEDIA_TYPE` | Missing or unsupported command media type.                                       |
| 500         | `INTERNAL_ERROR`         | Unexpected failure with a safe message.                                          |
| 503         | `SERVICE_UNAVAILABLE`    | Required service unavailable or billing admission closed.                        |
| 503         | `OUTCOME_UNKNOWN`        | Execution or acceptance is uncertain.                                            |

Select server status from the code mapping, not an arbitrary supplied status. Command bodies require `application/json`; normal parameters such as `charset=utf-8` are accepted. These rules do not replace raw-body webhook verification.

Successful commands return HTTP 200. `pending` and `interaction_required` are ordinary results. No error status proves rollback. Keep available selection and provider links for diagnosis.

| Example                                                                              | Result                                             |
| ------------------------------------------------------------------------------------ | -------------------------------------------------- |
| An open Go Checkout conflicts with a new Go Plus selection.                          | `CONFLICT`. Keep the original Checkout.            |
| Storage is unavailable before the command starts.                                    | `SERVICE_UNAVAILABLE`. The command did not run.    |
| A write was submitted, but Synza cannot confirm acceptance or rejection.             | `OUTCOME_UNKNOWN`. Do not assume the write failed. |
| Stripe confirms a credit pack payment is processing. No Customer action is required. | `pending`. Do not grant credits yet.               |

SDK-only `TRANSPORT_ERROR` and `RESPONSE_ERROR` follow [[billingApi#Client commands]]. Webhook acknowledgments follow [[webhook#Duplicates, ordering, and retries]], not command success semantics.
