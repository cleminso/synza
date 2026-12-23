# Runtime configuration and lifecycle

This contract defines configuration, readiness, shutdown, and upgrade compatibility. [[cli]] owns preparation and listeners; [[deployment]] owns supported execution platforms.

## Contents

Select storage management, then follow its configuration and lifetime requirements.

- [Integration configuration and lifecycle](#integration-configuration-and-lifecycle)
- [Package-integration interfaces](#package-integration-interfaces)
- [Storage support and compatibility](#storage-support-and-compatibility)
- [Upgrade preservation](#upgrade-preservation)
- [Runtime lifetime](#runtime-lifetime)

## Integration configuration and lifecycle

One required `storage` field selects Jazz management. Both modes expose the same billing methods and handler; management changes resource and schema ownership.

For host-managed storage, supply an existing Jazz backend instance and its complete generated `app`. A backend-client session cannot replace the backend instance.

For Synza-managed storage, pass an inline configuration object. The host imports neither Jazz nor storage factories.

### Application configuration

Runtime and publication use one shared configuration. Loading it starts no server or storage and does not require generated artifacts. Resolve host-managed app artifacts only when acquiring storage.

Configuration includes Plans, one payment provider, optional `on` callbacks, return policy, HTTP settings, and storage selection. Host-managed storage supplies a deferred loader for its backend and complete app. [[catalog]], [[webhook#Register handlers|host handlers]], and [[billingApi]] own their behavior.

The provider supplies a prepared app with billing and provider tables, even for Free Plans. [[publishCatalog|Free-only publication]] creates no provider resources. Stripe uses the client for requests and the webhook secret, account and mode for [[webhookProcessing#Delivery verification]].

Compose the two sets of declarations without opening storage or requesting provider work. [[boundaries#Application composition]] owns core and integration responsibilities.

HTTP configuration uses `basePath`, `identify`, and `approvedRequestOrigins`. `basePath` defaults to `/synza`; require a root-relative path without query, fragment, encoded segments, or dot segments. Remove trailing slashes. `/` mounts commands below `/api` and webhooks at `/webhook`.

`billing.handler(request)` is the sole host-facing billing HTTP entry point, including webhook ingress. No host enqueue callback, consumer method, standalone webhook handler, or queue-provider configuration is required. Identification is optional for trusted-server and webhook-only use.

Server routes use the created instance, not only its configuration. Forward the original Request to `billing.handler` under [[billingApi#Client commands]].

### Store examples

Both modes can export one `billing` instance. A separate `billingOptions` export is optional. This example uses Synza-managed SQLite.

```ts
import { createSynza } from "synza";
import { stripe } from "@synza/stripe";

export const billing = createSynza({
  plans,
  provider: stripe({ client, webhookSecret, account, livemode }),
  storage: { type: "sqlite", path: "./data/billing" },
});
```

| Synza-managed `storage`                             | Host supplies                                                                      |
| --------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `{ type: "sqlite", path }`                          | A durable directory.                                                               |
| `{ type: "memory" }`                                | No credentials or path.                                                            |
| `{ type: "remote", url, appId, secret }`            | The core URL, app ID, and server-side secret.                                      |
| `{ type: "remote", url, appId, backendCredential }` | The core URL, app ID, and a callback that returns a token or a Promise of a token. |

Choose one credential for Remote. See [[storage#Store options]] for defaults and store constraints.

| Mode          | When Synza needs storage                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------- |
| Host-managed  | Resolve the host's Jazz instance and complete generated app. Defer imports of modules that require generated files. |
| Synza-managed | Create Jazz with the configured store and the shipped billing app.                                                  |

### Catalog publication configuration

Publication uses the shared storage and provider configuration. No separate `publicationTarget` export or publication-only instance is required.

Standalone `push` can read `billing.options`. It opens storage for publication without starting the server instance or resuming billing work.

[[cli#Host-managed generation]] owns generation without storage or generated-app acquisition.

Publication waits for readiness and compatibility checks. On success, failure, or interruption, release only resources created for publication. Never close supplied Jazz or undo accepted work.

For Memory, publish programmatically through the same Jazz instance that serves billing calls. A standalone `push` opens a separate store. It cannot prepare the server's catalog.

Release a SQLite directory from the application before standalone publication opens it. Do not open a second handle to an active SQLite directory. A catalog preview can initialize the prepared app and migrations under [[cli#Storage authorization and preview]].

## Package-integration interfaces

Integration packages use `synza/provider` from the [export map](../../packages/synza/package.json). The server instance owns HTTP ingress. `synza/schema` exposes billing tables and permissions. `@synza/stripe/schema` combines them with Stripe tables and permissions.

The payment provider supplies the schema for its public [[billingApi#Shared representations|payment action]]. Response validation does not replace verification of the payment.

For current-Plan selection, a provider can report conflicting execution in the admission transaction. Do not contact the provider remotely. Core decides whether to admit the selection.

Binding and runtime internals remain private. Test aliases are not package APIs or plain-Node aliases. Production uses native package resolution; workspace resolution does not prove installed-package compatibility.

## Storage support and compatibility

[[storage#Storage modes]] owns management responsibilities; [[storage#Store options]] owns durability and store constraints. [[cli#Setup paths]] owns host-managed composition.

Checking the generated app does not prove that the store is ready.

| Check                   | Owner | Responsibility                                                                                                                                |
| ----------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Billing declarations    | Synza | Validate Plans and the provider contract. Each provider validates its own settings. |
| Billing definitions     | Synza | Check required billing tables, columns and relationships in the generated app. Extra billing columns must allow inserts through nullability or defaults. |
| Schema and migrations   | Jazz  | Apply the prepared app and its migrations during initialization.                                                                              |
| Storage readiness       | Jazz  | Report when the store is ready. Synza waits for readiness before accepting calls.                                                             |
| Host application tables | Host  | Check tables unrelated to billing and supply the generated app that matches the Jazz instance.                                                |

Reject incompatible billing definitions before accepting calls. Synza does not verify the identity of the whole app or audit permissions at runtime.

## Upgrade preservation

Supported upgrades preserve accepted billing state and the original meaning of unfinished work.

Start with a fresh billing store or a compatible store from a supported release. Reject incompatible state rather than reinterpret it. Stop incompatible billing execution before an upgrade. Verify compatibility before restart or rollback.

## Runtime lifetime

Reuse one `billing` instance across requests. Synza checks readiness before it runs a billing operation. Startup does not publish the catalog.

Target execution flow, not a file layout or implementation status. Construction acquires no resources. Calls share one runtime and retain their own context. See [[boundaries#Application composition]].

```text
createSynza(options) — once per instance
├── Resolve configuration
├── Prepare deferred startup from the resolved definition
├── Bind shared billing operations without running them
└── Return billing

First billing method, HTTP handler call, or billing.ready()
└── startRuntime() — private
    ├── Acquire dependencies
    ├── Await Jazz readiness and verify billing compatibility
    └── Provide BillingContext

billing.close() or Effect scope closure
├── Stop accepting calls
├── Interrupt pending startup or finish active local work
└── Release resources owned by Synza
```

| Entry point                               | Result                                                                                             |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `createSynza(options)`                    | Validate declarations synchronously and return `billing`. Open no storage.                         |
| `billing.options`                         | Read configuration without starting the runtime.                                                   |
| `generate`                                | Read declarations without storage or generated Jazz files.                                         |
| `status`                                  | Report available checks without initializing storage.                                              |
| `push`                                    | Initialize authorized storage for catalog publication independently of the server.                 |
| First billing method or HTTP handler call | Start automatically if needed. Wait for Jazz readiness and billing compatibility before execution. |
| `await billing.ready()`                   | Optional. Run the same startup checks without calling a billing operation.                         |
| `await billing.close()`                   | Stop accepting calls and wait for shutdown.                                                        |

Concurrent calls share one startup attempt. Cancelling a caller stops only that caller's wait. It does not interrupt startup. In both management modes, Jazz controls store opening, retries, and backoff.

| Situation                                                                | Synza behavior                                                                                                                        |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Jazz fails to open the store                                             | Report the error to waiting callers. Keep the same Jazz instance. Do not run or replay their billing operations.                      |
| A later `billing.ready()`, billing method, or HTTP request needs storage | Await `jazz.ready()` again. Jazz decides whether to retry or return the error. Synza adds no retry loop.                              |
| Other startup failure or interruption                                    | Release resources Synza acquired. Preserve the original failure and report any release failure. Do not restart this billing instance. |

The host owns its HTTP server, request cancellation, application work, and process termination. Server-only Jazz needs no client authentication endpoint or `/jazz` route.

### Synza lifecycle

For graceful shutdown, await `billing.close()` unless the host closes the owning Effect scope. Both paths run the same shutdown. If startup never began, no resources need cleanup.

Once shutdown starts, the instance rejects new calls permanently. Await `billing.close()` outside billing operations so shutdown cannot wait for itself.

| When `billing.close()` runs  | Host-managed Jazz                                                   | Synza-managed Jazz                                                                        |
| ---------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Before startup               | Do not acquire Jazz.                                                | Do not create Jazz.                                                                       |
| During startup               | Request interruption and wait for startup to stop. Leave Jazz open. | Request interruption and wait for startup to stop. Close any Jazz instance Synza created. |
| After a failed store open    | Leave Jazz with the host.                                           | Await `jazz.close()` without retrying the open.                                           |
| Ready or serving calls       | Finish active local work. The host can then close Jazz.             | Finish active local work, then await `jazz.close()`.                                      |
| Concurrent or repeated calls | Share the first close result, including failure.                    | Share the first close result, including failure. Never close Jazz twice.                  |

Idle storage stays open. Synza installs no process handlers. If `jazz.close()` fails, report the failure. Do not assume the store is available for [[storage#Database sharing and connections|reuse]].

Shutdown does not delete durable data, undo accepted changes, or prove that Stripe stopped processing a request.

Operations retain caller context and cancellation. Synza reports webhook failures to the delivery caller and continues to accept other calls.

[[webhook#Handler execution]] owns callback waiting, including its effect on shutdown.

### Jazz lifecycle

Synza-managed Jazz startup uses shipped generated artifacts; it does not compile a schema. [[cli#Storage authorization and preview]] owns native initialization and migrations. Initialization does not establish [[storage#Jazz transaction acceptance|acceptance of pending writes]].
