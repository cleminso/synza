# Authorization

The host authenticates the Caller and authorizes each billing action for a Customer. Jazz permissions control data access.

## Table of contents

Use the host rules for billing requests and the Jazz rules for direct database access.

- [Host boundary](#host-boundary)
  - [HTTP controls](#http-controls)
- [Native data access](#native-data-access)

## Host boundary

The Caller is the person or code that sends the request. The Customer is the billing identity that the request affects.

- The first HTTP approval authorizes [[customer#Identify HTTP requests|Customer setup]], including eligible Free defaults. Refuse the request here if the Caller cannot perform setup.
- Authorize each commercial effect before its writes or provider requests. Apply the same permissions to equivalent outcomes, regardless of command name. Refusing an additional permission blocks the transition, not the accepted setup.
- Authorize End through `cancel`, including any scheduled Change it replaces. This is not Resume. Selecting Free from paid also requires `subscribe`.
- Direct scheduled replacement of End or a Change requires both `subscribe` and `resume` authorization, not a separate Resume command. Do not restore renewal as an intermediate step. An immediate upgrade with conflicting intent instead requires explicit [[subscription#Subscription command decisions|Resume first]]. Compare [[selectPlan#Commitments through interruption]].
- A Customer ID or permission to select the Customer does not authorize the action.
- Authorize `addPaymentMethod` and `setDefaultPaymentMethod` independently. Neither authorizes unattended collection. Explain which future invoices can use a changed default.
- Refuse a change of authorized public Customer ID, source or commercial effect during execution or retry.
- Trusted calls for a Customer require the Customer ID but no Caller record or object. The host handles Caller attribution when needed.

The host obtains and retains consent for the intended use. Neither preparation nor successful payment proves consent. Do not charge without authorization or when a mandatory provider or mandate requirement is unmet.

For interactive payments, communicate the amount, currency and payment method policy. Explicit permission to charge the current Customer default suffices unless disclosure or provider rules require more. Use Checkout if the Customer wants to inspect or change the method or the host cannot provide suitable disclosure.

| Action                                                      | Explain before consent                                                                                                        |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Immediate upgrade                                           | Explain [[subscription#Change a Plan#Change charging]], delayed access, retained eligible source access and Fresh activation. |
| Scheduled Change                                            | Boundary, new price and cycle. A cycle switch alone preserves usage.                                                          |
| Replace End or Change                                       | Every changed commitment, even with one mutation. Explicit Resume is independent of the later purchase's success.             |
| [Cancel](../domain/subscription.md#cancel-and-move-to-free) | Outstanding payment remains. An upgrade can complete and move the cutoff to the resulting agreement's period end.             |
| Select Free from paid                                       | Name the selected Plan. Paid access stops at cutoff. Free starts on verified termination.                                     |

The host owns the accuracy and freshness of the billed Customer's [[billingApi#Customer resolution|identified profile]]. Only the host enforces public ID stability during authorization and outstanding local requests. Do not reuse an ID until deletion is confirmed and all prior requests and retries have stopped.

Local retries can resolve the public ID again. Premature reuse can apply a profile update or usage deduction to the replacement. Synza preserves [[customerLifecycle|native ownership]] for financial obligations, provider work and late results.

### HTTP controls

HTTP controls apply independently of Jazz data permissions.

| Control               | Question                                                | Responsibility                                                                                  |
| --------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `baseURL`             | Where does the request go?                              | [[billingApi#Client commands]] defines client routing and mounting.                             |
| Authentication        | Who sent the request?                                   | The host verifies the Caller's identity.                                                        |
| Authorization         | May the Caller take this action for this Customer?      | The host checks permission for each action.                                                     |
| CORS                  | May browser code from another origin read the response? | The host configures allowed origins explicitly and handles credentials and preflight responses. |
| CSRF protection       | Does the request come from an approved origin?          | Synza checks `Origin` on billing mutations that include cookies.                                |
| Return-URL validation | Where may payment navigation send the user?             | The host approves destinations under [[billingApi#Return destinations]].                        |

Synza does not handle CORS. CORS does not authorize actions or prevent all unwanted requests that include cookies.

[[billingApi]] owns client routing, mounting, and credential transmission.

For billing mutations that include cookies, Synza checks `Origin` before any Customer write or provider effect. The host must pass Synza a request URL with the intended API origin.

- Accept only the request URL's origin or an origin the host lists in `trustedRequestOrigins`.
- Reject missing, malformed, or `null` values. Never use `Referer` as a fallback.

Origin approval grants no billing permission. The host selects the frontend base and approves Checkout destinations separately under [[billingApi]].

Webhooks do not use the browser Origin check. [[webhookProcessing#Delivery verification]] defines delivery authentication. Await [[webhookProcessing#Receipt and effect acceptance|processing]] before acknowledgment.

## Native data access

Only servers can access billing tables in either management mode. Browsers send billing commands through `billing.handler(request)`.

- Host-managed backends can query composed billing tables. Backend-authority queries and server-side Synza reads trust the calling application. Synza does not check Caller, role, or tenant permissions for these reads.
- The host controls access and the response format. Return only data the recipient may receive.
- Use authorized Synza workflows for all billing mutations.
- Generated permissions deny direct client reads, inserts, updates, and deletes on all billing tables. This includes accounting, provider, operation, and recovery records. Preserve these rules in host-managed schemas and apply them to each new billing table.

Host application tables can retain their own client permissions. See [[cli#Setup paths]] for app and permission generation.
