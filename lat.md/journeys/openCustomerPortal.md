# Open the customer portal

An authorized caller requests provider portal access for a resolved Customer. The entry points, navigation result, and failure boundaries are agreed; portal access does not establish billing activation.

A [[billingApi#Client commands|client portal request]] creates or updates the Customer as needed through [[setupCustomer|Customer setup]] and returns a navigation URL. No separate client setup call or setup transaction is required.

A trusted server request supplies `customerId` and requires an existing local Customer under [[billingApi#Server-only Customer methods|Billing API]]. It does not perform automatic local setup.

The bound integration ensures the [[provider#Customer synchronization|provider Customer association]] when needed, then creates the portal session for the approved return destination. Client and trusted server entry points both use `customerPortal` and return `{ url }` under [[billingApi#Client commands|Billing API]].

Each explicit call requests an independent navigation session. SDK retries reuse that call's original key, parameters, and retry-window origin. Response loss returns `OUTCOME_UNKNOWN`; Synza does not retry the whole operation or retain portal sessions for cross-call recovery. The caller may explicitly request another independent session after an unknown result.

Session admission reads active Customer state and the intended provider association in one transaction. Reject new admission after removal intent. Already admitted provider work can finish after removal starts; Synza does not revoke issued portal URLs or promise a remote send fence.

[[stripe#Financial records and host interaction|Stripe interaction]] uses the merchant default configuration without runtime feature policing. [[billingApi#Return destinations|Return destinations]] and [[billingApi#Billing interaction results|failure meanings]] own validation and uncertain outcomes. Apply [[setupCustomer#Failure boundaries|setup failure boundaries]] if provider work fails. The host controls portal settings; [[subscriptions#External changes|Subscriptions]] defines accepted cancellation and resume, and excludes external Plan replacement and future-phase import.
