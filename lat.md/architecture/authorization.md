# Authorization

The host authenticates the Caller and authorizes each billing action for a Customer. Jazz permissions control data access.

## Table of contents

Use the host rules for billing requests and the Jazz rules for direct database access.

- [Host boundary](#host-boundary)
  - [HTTP controls](#http-controls)
- [Native data access](#native-data-access)

## Host boundary

The Caller is the person or code that sends the request. The Customer is the billing identity that the request affects.

- The host must authorize the requested action before any billing effect, including a Customer write.
- A Customer ID or permission to select the Customer does not authorize the action.
- Trusted calls for a Customer require the Customer ID but no Caller record or object. The host handles Caller attribution when needed.

[[billingApi]] defines how to identify the Customer. The host can authorize the action in `identify` and write Customer data after authorization.

### HTTP controls

HTTP controls apply independently of Jazz data permissions.

| Control               | Question                                                   | Responsibility                                                                                                          |
| --------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `baseURL`             | Where does the request go?                                 | [[billingApi#Client commands]] defines client routing and mounting.                                                     |
| Authentication        | Who sent the request?                                      | The host verifies the Caller's identity.                                                                               |
| Authorization         | May the Caller take this action for this Customer?          | The host checks permission for each action.                                                                            |
| CORS                  | May browser code from another origin read the response?    | The host configures allowed origins explicitly and handles credentials and preflight responses.                          |
| CSRF protection       | Does the request come from an approved origin?             | Synza checks `Origin` on billing mutations that include cookies.                                                        |
| Return-URL validation | Where may payment navigation send the user?                | The host approves destinations under [[billingApi#Return destinations]].                                                |

Synza does not handle CORS. CORS does not authorize actions or prevent all unwanted requests that include cookies.

[[billingApi]] owns client routing, mounting, and credential transmission.

For billing mutations that include cookies, Synza checks `Origin` before any Customer write or provider effect. The host must pass Synza a request URL with the intended API origin.

- Accept only the request URL's origin or an origin the host lists in `approvedRequestOrigins`.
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
