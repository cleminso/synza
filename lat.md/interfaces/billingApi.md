# Billing API

Synza's billing API defines server methods, client commands, result types, and errors. Both Jazz management modes expose the same agreed surface.

See [[setup|Setup and lifecycle]] for integration configuration, generation, startup, and shutdown.

## Table of contents

Read the target surface and entry-point contracts before deciding exact signatures.

- [Server-only Customer methods](#server-only-customer-methods)
- [Customer summaries](#customer-summaries)
- [Financial reads](#financial-reads)
- [Execution surfaces](#execution-surfaces)
- [Client commands](#client-commands)
- [Return destinations](#return-destinations)
- [Billing interaction results](#billing-interaction-results)
- [Shared errors](#shared-errors)
- [Purchase request identity and reentry](#purchase-request-identity-and-reentry)
- [Customer resolution](#customer-resolution)
- [Allowance configuration](#allowance-configuration)
- [Allowance checks and reporting](#allowance-checks-and-reporting)
  - [Local checks (deferred)](#local-checks-deferred)
- [Allowance results](#allowance-results)
- [Interface completion](#interface-completion)

## Server-only Customer methods

Configured instances in both Jazz management modes expose Customer mutations and local reads. [[billingReads|Billing reads]] owns query inputs and summaries; failures follow the shared error contract.

In examples, `billing` denotes a configured server-side Synza instance using either execution surface. Examples show method inputs, not a complete execution program.

| Method                                                                          | Intended behavior                                                                                                                                     |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `billing.upsertCustomer({ id, email, name, metadata, upsertProviderCustomer })` | Create or update the Customer profile, ensure eligible Free defaults, and return accepted local Customer state. Provider synchronization is optional. |
| `billing.getCustomer({ id })` | Read one Customer under [[billingReads#Customer queries]]. |
| `billing.listCustomers({ limit, offset, planIds })` | Read a Customer page under [[billingReads#Customer queries]]. |
| `billing.deleteCustomer({ id })`                                                | Follow [[customers#Removal]]. Return `{ success: true }` only after confirmed provider cleanup and accepted local deletion; an absent Customer fails as not found. |

`email`, `name`, and `metadata` follow the optional-field rules in [[customers#Setup and profile|Customers]]. `upsertProviderCustomer` is optional and defaults to `false`. With `true`, [[setupCustomer#Execution flow|accept local setup before synchronizing the provider Customer]] through the bound integration:

```ts
billing.upsertCustomer({
  id: "customer_123",
  email: "billing@example.com",
  upsertProviderCustomer: true,
});
```

These values are illustrative. An ordinary upsert performs no provider Customer synchronization. A successful explicit synchronization still returns accepted local Customer state; it does not add a provider-specific result object. [[setupCustomer#Failure boundaries|Failure boundaries]] distinguish accepted local changes from failed or uncertain provider work.

[[billingReads#Customer queries|Customer queries]] owns pagination, Plan filtering, and missing-Customer results. [[billingReads#Financial reads|Financial reads]] owns separate invoice and payment-method observations.

See [[setupCustomer|Customer setup]] and [[removeCustomer|Remove a customer]] for their journey contracts. Incomplete or uncertain removal fails through [[billingApi#Shared errors|shared errors]] while Synza retains disabled state and recovery evidence. No public pending-removal result, operation token, or polling method is added.

Trusted server counterparts of `subscribe` and `customerPortal` use an explicit `customerId` and require an existing local Customer. A missing Customer causes failure, not automatic setup. Hosts can explicitly upsert before calling them; setup may compose with an enclosing transaction. Check/report likewise require an existing Customer. This does not change automatic HTTP setup.

Direct `@synza/stripe` `subscribe(options, input)` returns a Promise; `/effect` exposes the same operation as an Effect. Hosts supply Jazz, generated tables, return-origin policy, and provider credentials when needed. [[subscriptions#Actions|Subscription actions]] distinguishes the agreed capability set from implementation.

Explicit upsert and automatic HTTP setup follow the same [[customers#Setup and profile|profile rules]] and [[customers#Free defaults|default rules]]. Local setup does not require a provider Customer and does not prove payment. The selected [[provider|provider workflow]] creates or synchronizes its Customer association when needed.

Backend-only methods trust the calling application. Pagination and plan filters select data; they are not access controls. [[authorization#Native data access|Authorization]] owns responsibility for exposing results.

## Customer summaries

[[billingReads#Customer summaries|Billing reads]] owns Customer, Subscription, and Entitlement summary types, including `CustomerProfile` used by identification.

## Financial reads

[[billingReads#Financial reads|Billing reads]] owns invoice and payment-method queries, pagination, freshness limits, and quantity encoding.

## Execution surfaces

Server billing methods are available through both Promise and Effect surfaces over the same billing operations.

The package root exposes Promise methods. Its `/effect` subpath exposes Effect methods. Both export `createSynza` and use the same billing method names, inputs, and result values.

Await Promise methods; compose and execute Effect methods through the host's Effect runtime. Both produce the agreed result values and share validation, business decisions, replay rules, and [[storage#Storage modes|Jazz management responsibilities]]. They do not implement separate billing behavior.

Root `createSynza` returns a Promise that resolves after [[setup#Integration configuration and lifecycle#Synza lifecycle|startup conditions]] succeed. The Effect creation surface performs the same initialization when executed; it does not require a Promise inside Effect code.

Both surfaces use [[billingApi#Shared errors|SynzaError]]. [[setup|Setup and lifecycle]] owns execution configuration; supporting both surfaces does not change host authorization.

The Promise wrapper executes the [[boundaries#Execution layers|shared Effect implementation]] and preserves the agreed result and error contracts. Both surfaces confirm [[storage#Jazz transaction acceptance|authority acceptance]] before returning an accepted billing outcome. [[setup#Integration configuration and lifecycle#Synza lifecycle|Setup]] owns runtime lifetime; the Promise wrapper preserves typed errors and sanitizes unexpected failures.

## Client commands

Client means the frontend SDK that calls Synza over HTTP. Its initial surface contains two billing mutations; neither requires a preliminary Customer-setup call.

```ts
await billingClient.subscribe({ planId, successUrl, cancelUrl });
await billingClient.customerPortal({ returnUrl });
```

The `synza/client` entry point implements these commands. The host resolves the Customer instead of requiring `customerId` in these calls.

Create the client without server configuration or a Jazz connection:

```ts
import { createSynzaClient } from "synza/client";

const billingClient = createSynzaClient({ baseURL: "/synza" });
```

Use `createSynzaClient<typeof billing>()` to infer Plan IDs from a configured server instance. Import that instance with `import type`; browser execution does not load server initialization. An unparameterized client keeps string inputs for dynamic or historical identifiers.

The factory accepts optional `baseURL`. It rejects query strings, fragments, credentials, whitespace, controls, backslashes, protocol-relative roots, and unsupported schemes. It removes trailing slashes. Native browser execution needs no Effect runtime.

| Concern | Contract |
| --- | --- |
| API root | Client `baseURL` defaults to `/synza` on the frontend origin. Append `/api` to form the API prefix. An absolute root, such as `https://api.example.com/synza`, supports a separate API origin. |
| Mounting | Server `basePath` defaults to `/synza` and matches the client root's path. Forward the original request path to `billing.handler(request)` without stripping that prefix. |
| Credentials | Send requests with `credentials: "include"`. The host configures authentication cookies; browser cookie policy can still prevent their delivery. |

All routes use `billing.handler(request)`. Replace `/synza` with the configured root path; no legacy aliases are added.

| Surface | Method | Default path |
| --- | --- | --- |
| Subscribe | POST | `/synza/api/subscribe` |
| Customer portal | POST | `/synza/api/customer-portal` |
| Stripe webhook | POST | `/synza/webhook` |

The browser SDK uses native `fetch` and exposes Promise methods without requiring an Effect runtime. It returns decoded success values and throws decoded HTTP errors. Navigation remains the caller's responsibility. Do not automatically retry browser mutations; preserve any original operation identity for reentry under the agreed retry contracts. Internal processing and provider retries remain separate.

| Browser failure | Contract |
| --- | --- |
| Network failure, timeout, or abort without a reliable response | Report a transport error without inventing an HTTP status. |
| Unreadable response or response that violates the contract | Report a response error and preserve any received HTTP status. |

Neither failure proves success or rollback. Reentry follows the existing operation-identity rules; do not start a replacement operation merely because the response failed. [[billingApi#Shared errors|Shared errors]] distinguishes these failures from a server-reported service-unavailable error.

[[authorization#Host boundary#HTTP controls|HTTP controls]] owns CORS and cookie-request protection. The API root is separate from the approved frontend base used for return destinations. [[stripe#Integration scope and API version|Stripe integration]] owns webhook registration; [[stripeExecution#Processing and recovery decisions|Stripe execution]] owns acknowledgment.

The public purchase input selects a logical Plan through `planId`. [[catalog#Purchase version selection|Catalog]] owns version selection; no public historical-version selection API is added.

[[subscriptions#Plan selection|Subscriptions]] owns grouping and source selection; the host supplies no source assignment. Follow [[subscriptions#Purchase occupancy|purchase occupancy]], [[subscriptions#Same-Plan resume|same-Plan resume]], and [[billingApi#Purchase request identity and reentry|purchase reentry]]. No resume flag or separate command is added.

Follow [[subscriptions#Conflicting and future changes|future-change rules]]. Conversions between cancellation and a paid schedule, and eligible immediate upgrades, include required cleanup in one call. No separate same-Plan resume is required. Explain that failed upgrade payment does not restore cleared intent and the source renews normally.

Customer-scoped HTTP handling identifies and upserts the Customer as needed. [[setupCustomer|Customer setup]] defines the required results, not a mandatory separate transaction. A browser Jazz session, hooks, local replica, or `/jazz` connection is not required.

`subscribe` requests a billing subscription; it is not a reactive Jazz subscription. Billing database reads stay server-side under [[authorization#Native data access|Authorization]]; this command client adds no native database access.

`customerPortal` has the same name on both surfaces. The trusted server shape is `billing.customerPortal({ customerId, returnUrl })`; the client shape above omits `customerId` because the host resolves it. Both return `{ url }` for navigation, not accepted billing activation. The host authorizes the capabilities it enables in the [[stripe#Financial records and host interaction|merchant-configured portal]].

Configured server, HTTP, and browser surfaces share portal execution. [[openCustomerPortal]] owns independent sessions, unknown outcomes, and removal admission.

`subscribe` returns the [[billingApi#Billing interaction results|billing interaction result]], not a raw provider Subscription. Neither a navigation URL nor returning from a provider page establishes access.

## Return destinations

The host selects the approved frontend base for each request and approves return destinations through the existing authorization boundary. Configured instances use `returnUrlBase` and `approvedReturnOrigins`. Request-origin approval remains separate.

Accept explicit absolute URLs or root-relative paths such as `/billing` for `successUrl`, `cancelUrl`, and `returnUrl`. Resolve root-relative paths against the host-selected, approved frontend base. Without an explicit base, require absolute URLs, including for trusted server calls. Never infer the base or destination approval from request headers, including Origin or Referer. The billing API base URL does not select the frontend base.

Before new purchase admission, the integration validates destinations required by its initiation flow. Scheduling, resume, Free selection, and same-currency immediate paid upgrades need no Checkout destinations. Retained requests use captured intent and their original route.

Require `returnUrl` for portal requests. Reject missing required destinations; do not default them to `/` or another destination. Supplied subscription destinations remain subject to approval even when the selected operation does not use them.

Require HTTPS; allow HTTP only for loopback development. Reject credentials, control characters, other schemes, and origin-changing relative forms such as `//other.example` or backslash variants. Resolve and validate each destination, then authorize its destination origin before Customer writes or provider work.

Resolve each invocation's destinations against its current approved frontend base. Authorize them before Customer writes or provider effects. Do not save the base or destinations as purchase intent, and do not compare URLs across the purchase key's lifetime.

The creating invocation uses approved absolute `success_url` and `cancel_url` values. SDK retries keep those parameters. Recover later navigation from the original verified Session. Changed invocation URLs never replace it.

Reauthorize original URLs under current policy before an SDK retry or returning a recovered Checkout continuation. Return a navigation refusal if approval is lost. Repeated calls recover the original Session.

Terminal replay and payment processing do not use a navigation-policy gate. Input validation and action authorization still apply to calls. First Checkout creation for an unprepared operation requires authorized caller context; internal processing gains no autonomous first-creation capability.

[[authorization#Host boundary#HTTP controls|HTTP controls]] owns CORS and cookie-request protection, separately from destination approval, action authorization, and Jazz permissions.

## Billing interaction results

`SubscribeResult` describes the local outcome and available payment interaction. All execution surfaces share this contract.

```ts
interface SubscribeResult {
  readonly status: "accepted" | "scheduled" | "interaction_required" | "pending";
  readonly paymentUrl: string | null;
  readonly requiredAction?: {
    readonly type: string;
    readonly paymentIntentId?: string;
  } | null;
  readonly invoice?: {
    readonly currency: string;
    readonly hostedUrl: string | null;
    readonly providerInvoiceId: string;
    readonly status: string | null;
    readonly totalAmount: number;
  };
}
```

`accepted` requires [[storage#Jazz transaction acceptance|Jazz acceptance]] of the requested local decision and any required provider verification. A same-Plan no-op does not grant allowances or prove current access. `scheduled` confirms future purchase intent, not a target assignment or activation. Existing [[subscriptions#Accepted access|access and activation rules]] still apply.

`paymentUrl` is the Checkout URL, or `null`. `requiredAction` carries a known provider action, such as authentication, and defaults to `null`. `invoice` is an optional interaction summary, not the complete financial-read projection. Its `status` is provider state, not Synza's top-level outcome. Null URLs or actions do not prove acceptance.

Inline `invoice.totalAmount` uses integer minor units of `invoice.currency`. It is a JSON-compatible safe-integer `number` on every execution surface. Reject unsafe conversion; do not round or clamp. This does not change the native `bigint` amounts returned by [[billingReads#Financial reads|local financial reads]].

`interaction_required` provides a usable continuation through `paymentUrl` or `invoice.hostedUrl` for the existing operation. Hosted pages handle payment confirmation. The response contains no client secret; the host needs no Stripe.js integration.

`pending` means known unfinished work without an immediate customer interaction. A required interaction with no usable continuation is a failure, not ordinary pending or accepted activation. Provider URLs can expire or become unpayable; returning one does not guarantee payment completion.

Distinguish invalid input, authorization failure, missing Customer, business refusal, confirmed operational failure, and unknown outcome. Promise calls reject and Effect calls fail with the same meanings. Do not flatten these failures into an accepted result. Report known local acceptance accurately; later provider failure does not roll back accepted Customer setup.

## Shared errors

Promise methods reject with `SynzaError`; Effect methods fail with it; the browser SDK decodes HTTP errors into the same class. No subclass hierarchy is added.

```ts
declare class SynzaError extends Error {
  readonly code: string;
  readonly status?: number | undefined;
  constructor(options: {
    readonly code: string;
    readonly message: string;
    readonly status?: number | undefined;
  });
}
```

Codes are stable uppercase identifiers. Messages are safe for callers. HTTP command errors use JSON `{ code, message }`; exclude credentials, internal errors, and unfiltered provider errors. The SDK retains a received HTTP status in `status` when available; a transport failure has no invented status. Server status selection follows the code mapping, not an arbitrary supplied status.

Processor-loop unavailability follows [[setup#Integration configuration and lifecycle#Synza lifecycle|Synza lifecycle]]. Newly rejected calls use `SERVICE_UNAVAILABLE`; billing HTTP commands return HTTP 503. Already admitted work retains its execution and acceptance rules.

Command bodies require `application/json`; accept normal media-type parameters such as `charset=utf-8`. Missing or unsupported media types receive HTTP 415. Parse command input once under [[billingApi#Customer resolution|Customer resolution]]; malformed JSON receives HTTP 400. These parsing rules do not replace raw-body webhook signature verification. The host handles CORS preflight before Synza routing.

| HTTP status | Code | Meaning |
| --- | --- | --- |
| 400 | `INVALID_INPUT` | Invalid input, including malformed command JSON. |
| 401 | `UNAUTHENTICATED` | Missing or invalid authentication. |
| 402 | `PAYMENT_REQUIRED` | The verified source obligation must be resolved before upgrading and has no usable payment continuation. |
| 403 | `FORBIDDEN` | Action or request origin denied. |
| 404 | `NOT_FOUND` | Unknown path or resource not found. |
| 405 | `METHOD_NOT_ALLOWED` | Known path with an unsupported method; include `Allow: POST`. |
| 409 | `CONFLICT` | Conflicting operation or changed retry intent. |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Missing or unsupported command media type. |
| 500 | `INTERNAL_ERROR` | Unexpected internal failure. |
| 503 | `SERVICE_UNAVAILABLE` | A required service is unavailable. |
| 503 | `OUTCOME_UNKNOWN` | Billing execution or acceptance is uncertain. |

The SDK uses `TRANSPORT_ERROR` for failure without a reliable response, and `RESPONSE_ERROR` for an unreadable or invalid response. Neither is a decoded server error or proof of rollback. [[billingApi#Client commands|Client commands]] owns their transport behavior.

Successful commands return HTTP 200 with their existing result shapes. `pending` and `interaction_required` are ordinary results, not HTTP errors. An error status does not prove rollback or permit repeating billing effects. Webhook responses follow [[stripeExecution#Processing and recovery decisions|their receipt contract]].

An unknown outcome retains available original-operation correlation. It does not prove rollback or authorize repeating provider effects. [[billingApi#Purchase request identity and reentry|Purchase reentry]] uses the original request key; this result shape adds no public recovery method or blanket retry guarantee for other operations.

## Purchase request identity and reentry

`requestKey` is optional on Promise, Effect, and client `subscribe` calls. Synza owns billing coordination and recovery, including different-Plan cross-currency replacements.

- When omitted, Synza generates one key per invocation and reuses it for internal retries. Separate calls receive separate keys; generated keys do not provide reentry across calls or page reloads.
- Callers can supply a stable string key for retries across separate calls, reloads, or server jobs. Preserve that key and requested logical Plan ID, including after a lost response. Example keys do not prescribe a format.

[[purchases#Identity and captured intent|Purchases]] owns key scope and retained selection. Its [[purchases#Reentry and replay|reentry rules]] and [[purchases#Retention and closure|retention rules]] govern matching identity, historical outcomes, and closure. [[billingApi#Return destinations|Return destinations]] owns invocation approval and frozen Checkout URLs.

This section retains the public request-key contract for source references. It adds no public recovery method or new purchase entity.

## Customer resolution

Customer-scoped operations use the [[customers#Public Customer ID|public Customer ID]]. The entry point determines how trusted code supplies it.

| Entry point                         | Contract                                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trusted server call                 | Trust the calling application and use its explicit `customerId`. HTTP identification is bypassed.                                                             |
| Synza Customer-scoped HTTP endpoint | Require host identification that returns Customer identity/profile, not a Caller or permission object. Missing configuration or a null result rejects access. |
| Host-owned route or server action   | The host authenticates, resolves the Customer, and authorizes the action before making a trusted Synza call.                                                  |
| Job or webhook                      | No request-identification callback is required. Use a trusted explicit Customer ID or a verified stored provider association.                                 |

The host can reuse its existing authentication. No second identity system or mandatory Caller object is introduced. [[authorization#Host boundary|Authorization]] owns the action-permission requirement.

HTTP identification does not replace authorization. The host must authorize the requested action; no dedicated `authorize` callback is required. A client-selected Customer ID must not bypass trusted resolution or the host's access decision.

If HTTP input explicitly supplies a Customer ID, require it to match the trusted resolved ID exactly under [[customers#Public Customer ID|ID validation rules]]. Reject a mismatch before Customer writes or provider effects. Trusted server calls retain their explicit-ID contract.

Use one `identify` callback with the incoming request, action, and validated input. Parse input once; the callback must not depend on rereading a consumed body. `CustomerProfile` is defined in [[billingReads#Customer summaries|Customer summaries]].

```ts
type SubscribeInput = {
  readonly planId: string;
  readonly requestKey?: string | undefined;
  readonly successUrl?: string;
  readonly cancelUrl?: string;
};

type CustomerPortalInput = { readonly returnUrl: string };

type IdentifyContext = { readonly request: Request } & (
  | { readonly action: "subscribe"; readonly input: SubscribeInput }
  | { readonly action: "customerPortal"; readonly input: CustomerPortalInput }
);

type CustomerIdentity = CustomerProfile & { readonly customerId: string };

type Identify = (
  context: IdentifyContext,
) => CustomerIdentity | null | Promise<CustomerIdentity | null>;
```

The host authenticates, resolves the Customer, and authorizes the action in this callback. It may ignore context fields it does not need. Profile values follow [[customers#Setup and profile|Customer rules]]; the result contains no Caller or permission object.

Configured instances implement routing, validation, identification, and HTTP error encoding. `identify` is optional for trusted-server and webhook-only use; Customer HTTP commands reject access when it is absent.

Automatic setup checks retained purchase identity in its acceptance transaction, before Customer writes. Invocation destinations require approval before writes. Terminal purchase replay skips setup and navigation-policy checks, including during removal while retained records exist. Unresolved work does not gain the setup exception.

Return null for failed identification (`UNAUTHENTICATED`, HTTP 401). Signal action denial with `SynzaError` code `FORBIDDEN` (HTTP 403). Unexpected callback exceptions become `INTERNAL_ERROR` with a safe HTTP 500 message. No separate authorization callback or callback-only error type is required.

Client inputs omit `customerId`; trusted server counterparts add it and bypass `identify`. Both use the same input meanings and result values.

[[provider|Provider interfaces]] owns provider verification; a browser session is not required for webhook processing.

## Allowance configuration

The host configures the limit and reset interval in each metered Plan inclusion. Synza enforces these terms; the host does not implement their accounting. Replacement always uses Fresh. Renewal has no selector.

[[declarations|Declarations]] owns the Feature and Plan API. [[catalog#Plan feature terms|Catalog terms]] owns defaults and versioning. [[allowances|Allowances]] owns renewal and replacement outcomes.

Follow [[allowances#Replacement policies|replacement accounting]]. Host-provided Customer-facing terms must explain the [[selectPlan#Supported scenarios|allowance effects]] before commitment. No allowance-preview API is selected.

## Allowance checks and reporting

Configured instances in both Jazz management modes expose `check` and `report` with object inputs. [[setup|Setup]] owns instance creation.

Direct exports also accept `(db, tables, input)`. The root executes Promise wrappers; `/effect` exposes the same operations as Effects.

Assume Customer `user_123` already exists and metered Feature `image_credits` is configured in the catalog. One successful image consumes one unit. The calls below do not create the Customer or register the Feature.

Before generation, check one unit:

```ts
billing.check({
  customerId: "user_123",
  featureId: "image_credits",
  required: 1,
});
```

After successful generation for the host's operation `image-job-42`, report one unit:

```ts
billing.report({
  customerId: "user_123",
  featureId: "image_credits",
  attemptId: "image-job-42:credits",
  amount: 1,
});
```

Both methods require `customerId` and `featureId`. For metered checks, `required` is an optional positive safe-integer threshold, defaulting to `1`. Reports require `attemptId`; `amount` is optional and defaults to `1` under [[allowances#Quantity accounting|quantity rules]].

Use `required` for the check threshold and `amount` for reported consumption. These methods do not introduce a Customer-bound facade.

The host supplies `attemptId` to identify this one report, not as printed output or an authentication credential. It can derive the value from an existing operation ID, as above, or generate an ID once for the report. No separate Synza identity service is required.

The host must retain or reconstruct the same identity for retries. Synza uses it to find the retained decision and prevent duplicate consumption under [[allowances#Report identity and replay|replay rules]]. Retry the example with the same Customer, Feature, amount, and `image-job-42:credits`; do not generate a new ID merely because the response was lost. A different report needs a different ID, including a report for another Feature in the same operation.

The values and ID format above are illustrative. Do not reuse `image-job-42:credits` for every image. Follow [[reportUsage#Example: Generate an image|the image-generation journey]] for the work between the two calls and for refusal handling.

[[allowances#Check eligibility|Allowances]] owns access-check decisions and their non-reserving meaning. [[storage#Allowance evaluation|Storage]] owns lazy evaluation.

A report supplies the Customer, Feature, caller-generated report identity, and optional amount. Policy selection stays in Plan terms. [[allowances#Report identity and replay|Identity and replay]] defines matching intent, conflicts, and historical results.

[[allowances#Report eligibility|Report eligibility]] distinguishes invalid targets from unavailable allowance for new attempts. Unknown or Boolean report targets produce validation errors without binding `attemptId`. A known metered target with insufficient eligible allowance produces a retained refusal. Unknown-Feature checks return `INVALID_INPUT` under [[allowances#Check eligibility|the check contract]].

Distinguish accepted consumption, business refusal, intent conflict, invalid input, authorization failure, operational failure, and uncertain acceptance. [[billingApi#Allowance results|Report results]] return the consumption decision and consumed quantity; a public deduction list is not required.

The host must authorize every call, including retries, using the existing [[authorization#Host boundary|trust boundary]]. Replay does not recheck today's allowance eligibility. A replayed success is not permission to repeat the host's application work.

The host's application action is outside [[storage#Report acceptance|atomic reporting acceptance]]. Check, perform work, then report is not a reservation or an atomic transaction spanning that work. Follow [[reportUsage|Report usage]] for acceptance, refusal, and retry.

### Local checks (deferred)

Local-only checks are not part of the selected interface. A future option needs explicit staleness and missing-data rules; it must not claim authority-confirmed accounting.

Even a current check reserves nothing. [[storage#Report acceptance|Reports]] still require authority acceptance, and the host must handle refusal after completed application work.

## Allowance results

These are the agreed result value types for both direct server execution surfaces. Quantities use native `bigint`; failures use [[billingApi#Shared errors|shared errors]].

```ts
type Balance = {
  readonly remaining: bigint;
};

type CheckResult = {
  readonly allowed: boolean;
  readonly balance: Balance | null;
};

type ReportResult = {
  readonly success: boolean;
  readonly consumed: bigint;
};
```

`remaining` is the exact sum of available units from eligible metered Entitlements. Safe-integer numeric inputs do not bound that combined total.

The [[allowances#Check eligibility|domain check outcomes]] map to result fields as follows, for an existing Customer and a known Feature:

| Check case                    | `allowed`                                        | `balance`                                                 |
| ----------------------------- | ------------------------------------------------ | --------------------------------------------------------- |
| Boolean access allowed | `true` | `null` |
| Access denied without an eligible Entitlement | `false` | `null` |
| Metered allowance evaluated | The domain decision | A `Balance`, including `{ remaining: 0n }` when exhausted |

The aggregate has no `limit`, `resetAt`, or `unlimited` field. Recurring limits are not balance caps, allocations can renew separately, and Boolean access has no quantity balance.

Report success returns `success: true` and the full normalized amount as `consumed`. Business refusal returns `success: false` and `consumed: 0n`. An identical retry returns the original result under [[allowances#Report identity and replay|replay rules]]. Reports return no balance snapshot; use a check for current availability.

Intent conflicts, invalid input, authorization failures, operational failures, and uncertain acceptance are [[billingApi#Shared errors|errors]], not business refusals. Do not flatten them into `success: false`.

Invalid report targets follow [[allowances#Report eligibility|eligibility rules]]; they do not return a `ReportResult` or establish replay evidence.

Per-Entitlement recurring limits and renewal boundaries belong in [[billingReads#Customer summaries|Customer Entitlement summaries]], not these check/report results. Total Feature consumption, scoped period consumption, and available balance remain distinct under [[allowances#Replacement policies|current-period accounting]].

[[schema#Quantity fields|Schema]] owns persisted integer ranges; [[storage#Quantity bounds and verification|Storage]] owns allocation bounds and atomic range failures. Both execution surfaces return the same quantities; these types do not define a complete error contract.

Native `bigint` needs encoding only when crossing a boundary such as JSON. Hosts own the response format of their own routes under [[authorization#Native data access|data-exposure rules]]. Direct server methods require no JSON conversion. This adds no HTTP read endpoint or generic codec; encoding remains to be specified if an agreed Synza HTTP response carries quantities.

## Interface completion

The configured server, HTTP, and browser surfaces share implemented command wiring and error encoding. This does not establish complete runtime verification.

Configured Promise and Effect instances infer Plan IDs for `subscribe` and Customer Plan filters, and Feature IDs for `check` and `report`, from their declarations. Literal declarations produce unions. Broad or empty declaration arrays retain string inputs.

Inference does not change runtime validation, retained capture, or replay. Direct server operations retain string inputs for historical identifiers absent from current declarations. The unparameterized browser client retains the same string-ID route; it does not select historical versions or bypass authorization.

[[setup#Interface completion|Setup and lifecycle]] owns configuration assembly, generation, migrations, and lifecycle wiring.

[[customers#Removal|Customers]] owns identity lifecycle and deletion. [[subscriptions|Subscriptions]] owns transition and external-change scope; merchant portal configuration does not broaden it. [[authorization#Native data access|Authorization]] fixes server-only billing data access in both management modes.

[[declarations#Interface completion|Declarations]] owns its remaining types and validation-error details.

[[customers#Setup and profile|Customers]] owns profile and default-setup policy. Whether authorized Customer writes occur inside a callback or in request handling does not change the host's authorization responsibility.
