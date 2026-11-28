# Setup and lifecycle

Configure Synza's integration, generate host-managed Jazz definitions, and connect resource startup and shutdown. These contracts apply to both Jazz management modes.

## Table of contents

Read the integration contract before choosing generation and lifecycle wiring.

- [Integration configuration and lifecycle](#integration-configuration-and-lifecycle)
  - [Storage and platform configuration](#storage-and-platform-configuration)
  - [Store examples](#store-examples)
  - [Plugin configuration](#plugin-configuration)
  - [Host-managed generation](#host-managed-generation)
  - [Synza lifecycle](#synza-lifecycle)
  - [Jazz lifecycle](#jazz-lifecycle)
- [Interface completion](#interface-completion)
- [Official documentation](#official-documentation)

## Integration configuration and lifecycle

Synza targets existing Jazz apps and backends that use Jazz only through Synza. Supplied-Jazz startup and generation implement the subset below. Managed stores and platform adapters remain targets.

[[storage#Storage modes|Storage]] defines who manages resources. [[storage#Store options|Store options]] lists the independent store choices and their runtime and credential requirements.

- `storage` receives either an existing Jazz instance or a Synza storage configuration object under the contract below. [[storage#Storage modes|Storage modes]] assigns schema and resource ownership.
- [[storage#Store options|Store options]] owns placement, credentials, and persistence requirements. Synza does not provision a remote core or issue its credentials.
- The host supplies the integration's server-side API credential and one webhook signing secret through the Stripe plugin below. Stripe uses one snapshot registration and one route through `billing.handler(request)`. [[stripe#Integration scope and API version|Stripe integration]] owns the registration and version requirements.
- The host supplies [[declarations|Feature and Plan declarations]] through `plans`.
- The host can supply an optional `on` map for [[appEvents|app events]]. That contract owns lifecycle triggers, named and catch-all handlers, and best-effort delivery limits.
- Server-only Jazz needs neither `authenticate` nor a mounted `/jazz` endpoint. Customer-scoped billing HTTP endpoints require host authentication, Customer resolution, and action authorization under [[authorization#Host boundary|Authorization]].

`billing.handler(request)` is the sole Synza billing HTTP entry point, including webhook ingress. Queue storage and processing stay internal: no public enqueue callback, consumer method, standalone webhook handler, or queue-provider configuration. This keeps host setup focused on billing rather than queue mechanics.

[[deployment|Deployment]] owns the selected long-running target. [[vercelAdapter|Vercel adapter]] records the proposed platform integration. [[stripeExecution#Processing and recovery decisions|Stripe execution]] owns internal processing and recovery.

### Storage and platform configuration

One required `storage` field selects Jazz management. Optional `platform` selects integration with the application's hosting platform.

This agreed configuration excerpt describes inputs, not the complete billing configuration or implemented exports:

```ts
import type { Jazz } from "jazz-tools/backend";

type StorageAndPlatformOptions = {
  storage: Jazz | SynzaStoreConfig;
  platform?: SynzaPlatformAdapter;
};
```

`Jazz` means a supplied instance: host-managed Jazz. `SynzaStoreConfig` means an object with `type: "sqlite"`, `"remote"`, `"memory"`, or `"vercel"`: Synza-managed Jazz. Require one valid value; do not add a second `jazz` property or infer management from placement.

Synza translates each configuration object through Jazz's matching native factory. Reuse Jazz option types, validation, and defaults instead of implementing another storage engine. Native `JazzStore` descriptors are an internal translation result, not this host input contract.

The table defines the basic configuration fields, not exhaustive TypeScript declarations. Preserve supported optional Jazz settings with their native types; do not expose internal SDK test hooks as Synza options.

| `type`     | Basic fields                                                        | Meaning                                                                                        |
| ---------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `"sqlite"` | `path: string`                                                      | Durable directory for the embedded core.                                                       |
| `"memory"` | None                                                                | Disposable embedded core.                                                                      |
| `"remote"` | `url: string`, `appId: string`, and `secret` or `backendCredential` | Connect to an existing core. A credential callback returns `string` or `Promise<string>`.      |
| `"vercel"` | Required `namespace` and `region`                                  | Native namespace string or callback; region identifies the core's location.                    |

Derive optional fields such as blob settings and Vercel workload credentials from the selected Jazz version. Exact public type exports and advanced-option coverage need implementation and compatibility checks. Basic Synza-managed setup requires no factory import from Jazz or a `synza/storage` entry point. Jazz remains a dependency, including native-runtime and optional platform requirements.

`SynzaPlatformAdapter` names the Synza platform-integration contract, not a Jazz store adapter. It covers entrypoint wiring, lifecycle, connections, and deployment templates. Its method interface remains unresolved. Omission selects long-running backend integration under [[setup#Integration configuration and lifecycle#Synza lifecycle|Synza lifecycle]].

The root `createSynza(...)` is asynchronous. It initializes resources and starts discovery and processing before returning the billing instance. [[setup#Integration configuration and lifecycle#Synza lifecycle|Synza lifecycle]] owns startup conditions, failure cleanup, and shutdown.

For supplied Jazz, the host also supplies `app` from its complete `jazz.generated` module. Use the same app that configures Jazz. Synza checks required billing definitions, not arbitrary app/instance association. The host owns correct pairing.

Expected billing metadata, initialization callbacks, operation binding, and processor controls stay internal. They are not host configuration or public package exports.

Internal binding follows [[boundaries#Execution layers|core operation ownership]] and shares Effect/Promise operations over initialized, schema-compatible storage. Runtime owns processor readiness, admission, and cooperative disposal; Stripe owns discovery and dispatch. Supplied-Jazz creation is implemented; Synza-managed storage initialization remains unfinished.

For supplied Jazz, validate required billing schema compatibility before admission; do not reconfigure the host's store or promise a runtime permissions audit. The host preserves generated permission denials. For a storage configuration object, Synza uses its complete billing app and permissions; that mode remains unfinished.

### Store examples

These examples omit required plugin and Plan configuration. Supplied-Jazz creation is implemented. Store-object and platform examples remain targets; Vercel execution remains proposed.

Basic Synza-managed SQLite setup:

```ts
import { createSynza } from "synza";

const billing = await createSynza({
  storage: { type: "sqlite", path: "./data/billing" },
});

// Mount billing.handler(request) in the host's HTTP server.
```

SQLite is the basic official-documentation example, not an implicit store selection. Use a durable directory for production.

Host-managed Jazz, using an application database or a separate host-managed billing database:

```ts
import { createSynza } from "synza";
import { billing } from "./billing";

const runtime = await createSynza({ ...billing, storage: jazz, app });

// Admit billing traffic after creation completes.
```

Here `jazz` is the host's configured instance. Follow host-managed generation below before runtime initialization.

Remote Core, with values supplied by the host's core operator:

```ts
import { createSynza } from "synza";

const billing = await createSynza({
  storage: { type: "remote", url, appId, secret },
});
```

For workload authentication, supply `backendCredential` instead of `secret`:

```ts
const billing = await createSynza({
  storage: { type: "remote", url, appId, backendCredential },
});
```

The host supplies a callback returning a fresh accepted token. Synza manages the connection, not remote infrastructure or credential issuance.

Disposable development or tests:

```ts
import { createSynza } from "synza";

const billing = await createSynza({ storage: { type: "memory" } });
```

Memory authority cannot establish recovery after process loss.

Proposed Vercel deployment with Synza-managed Jazz:

```ts
import { createSynza } from "synza";
import { vercelAdapter } from "synza/vercel";

const billing = await createSynza({
  storage: {
    type: "vercel",
    namespace: "billing-production",
    region: "iad1",
  },
  platform: vercelAdapter(),
});
```

Proposed Vercel deployment with host-managed Jazz:

```ts
import { createSynza } from "synza";
import { vercelAdapter } from "synza/vercel";

const billing = await createSynza({
  storage: jazz,
  platform: vercelAdapter(),
});
```

The `synza/vercel` entry point and `vercelAdapter()` are proposed. The namespace shown is production-only; choose separate namespaces for other environments. These snippets do not configure a separate worker's credentials or prove preview processing. [[vercelAdapter|Vercel adapter]] records proposed platform wiring, availability limits, and outstanding verification.

### Plugin configuration

The host exports plain configuration from `billing.ts`. Runtime creation is separate. Package-owned plugin factories declare contributions without opening storage or requesting provider work.

Export a named `billing` object or a default object. `SynzaConfig` contains Plans, plugins, callbacks, return policy, and optional HTTP configuration. It requires neither `storage` nor `app`.

HTTP configuration uses `basePath` (default `/synza`), `identify`, and `approvedRequestOrigins`. The base path is a root-relative path without query, fragment, encoded segments, or dot segments. A trailing slash is removed. `/` mounts commands below `/api` and webhooks at `/webhook`.

`identify` follows [[billingApi#Customer resolution]]. Request-origin approval follows [[authorization#Host boundary#HTTP controls]]. Neither field changes trusted server calls or webhook authentication.

```ts
import type { SynzaConfig } from "synza";
import { stripe } from "@synza/stripe";
import { plans } from "./product";

export const billing = {
  plans,
  plugins: [stripe({ apiKey, signingSecret })],
} satisfies SynzaConfig;
```

The host supplies credentials in this module. Runtime imports the object and awaits `createSynza({ ...billing, storage: jazz, app })`. Importing configuration does not create a billing instance.

Use `plugins: [stripe({ apiKey, signingSecret })]` with the Stripe factory from `@synza/stripe`. Exactly one payment provider is required for the supplied-Jazz implementation. Other plugin roles must not replace that provider or core commands.

Factories return plain contribution objects with an identifier, tables, and optional payment preparation. Configuration stays in factory closures. Core resolves these contributions; there is no registration layer or generic hook framework.

Reject duplicate plugin identifiers, table-name collisions, and multiple payment providers. Core owns startup, admission, operation binding, and processor lifetime. Stripe supplies its tables, provider capabilities, webhook ingress, and processor implementation.

The host passes Plan declarations as `plans`. Creation validates declarations but does not retain or publish the catalog. Dashboard execution and a plugin-authoring SDK are outside the implemented interface.

Supplied-Jazz instances expose the [[billingApi|server methods]], Customer HTTP commands, and Stripe webhook ingress. [Setup work](../../todo.md/setup.md) tracks managed-storage and lifecycle integration.

### Host-managed generation

Synza's CLI generates native table definitions and explicit permission denials in one local module. The host composes one complete Jazz app and keeps its whole-app migration history.

`synza generate --config ./billing.ts --output ./billingSchemas.ts` imports the named `billing` export or the default export. Both paths are relative to the working directory. Those filenames are also the defaults. Identical output is unchanged; replacing different output requires `--yes`.

The output imports only Jazz schema builders. It exports `tables` containing Core and configured plugin definitions, then explicit deny `permissions` for every collected table. The host imports this local module, not package schema entry points. Generation creates neither a second app nor a migration history.

Generation preserves scalar, string-enum, and JSON columns, optionality, literal defaults, references, relations, indexes, branching, and retention. Unsupported declarations fail before output replacement. Array columns, payload enums, merge strategies, computed fields, and transforms are not supported.

The CLI imports plain configuration, validates declarations and plugin contributions, and collects their tables. It does not call `createSynza`, initialize Jazz, check running billing compatibility, verify a provider destination, or start processing. No environment flag or hidden creation return selects generation.

Generation requires neither a running Jazz instance nor generated host artifacts. Generate the billing fragment before importing it into host schema composition. Missing imports fail directly; Synza does not scaffold host artifacts or intercept imports. Configuration imports execute trusted host code and can have host-owned side effects.

Check required billing column representations, nullability, defaults, references, relations, indexes, retention, and branching against the supplied app. Required fields retain their untransformed generated representations. Permit unrelated host tables and their transforms. Additional billing columns must be nullable or have defaults, so existing inserts can omit them. This is not a whole-app identity or permissions audit.

The host composes the generated `tables` and `permissions` through Jazz schema-authoring APIs:

```ts
import { schema as s } from "jazz-tools";
import { tables as billingTables, permissions as billingRules } from "./billingSchemas";

export const schema = s.defineSchema({
  ...billingTables,
  ...hostTables,
});

export const permissions = schema.definePermissions({
  ...billingRules,
  ...hostRules,
});
```

Generate table definitions, not a separate deployed billing app. The host combines the generated billing permissions with its app permissions. Keep table names distinct: object spread overwrites duplicate keys, and permission spread replaces rules for the same table rather than combining them.

Every table needs a permission entry. Generated billing rules deny every direct client read and write under [[authorization#Native data access|the server-only billing boundary]]. Host composition must preserve those denials. An empty entry denies every operation; an omitted operation is denied. Compose rules through the complete schema's permission builder.

Regeneration replaces generated files; it does not merge manual edits. Keep customization in generation inputs and host composition, outside generated files.

Generated billing permission files must include this warning:

```text
Generated by Synza. Do not edit this file. Regenerate it through Synza tooling.
Preserve these billing permission denials when composing application permissions.
```

Jazz validates the supplied permission definitions and enforces the resulting rules. This does not prove that the host preserved Synza's denials. Synza supplies the generated rules; the host owns their preservation. A warning does not prevent host changes.

For an existing store, preserve the current schema snapshot before upgrading packages or changing definitions. Regenerate the billing module to capture package definition changes before reviewing whole-app migrations.

Run Synza generation after configuration or package changes. Review the complete app's schema changes, run `jazz-tools migrations create --name <name>`, resolve every generated `TODO`, then run `jazz-tools generate` and `jazz-tools generate --check`. The host owns this whole-app workflow.

Runtime code imports `app` and row types from `jazz.generated` and permissions from `jazz.permissions.json`, not authoring `schema.ts`. Jazz generates `jazz.app.json`, `jazz.permissions.json`, and bindings. Keep those artifacts together; do not edit them by hand. Migrations are included in the generated app, not mounted through `migrations/index.ts` or an explicit `{ migrations }` option.

Do not merge an independent Synza migration history into the host app. Generate and check the complete app, not unresolved Synza schema fragments.

Jazz's [generation contract](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/CHANGELOG.md) and [Better Auth example](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/examples/auth-betterauth-chat/schema.ts) establish the assembly pattern. The [configured-host check](../../packages/cli/test/integration.test.ts) exercises Synza generation, native Jazz generation, and Promise startup without prior migrations or data. It does not prove migration-history preservation or an existing-store upgrade. It uses memory storage and a Stripe transport double, not a live provider.

### Synza lifecycle

The host awaits asynchronous creation before billing traffic. Strict startup is selected. Processor and resource cleanup stay internal. Supplied-Jazz creation implements this path; managed resource initialization remains unfinished.

- Await `createSynza(...)` before admitting billing traffic. It resolves when required resources are usable, startup discovery is active, and the processor has started; the backlog need not be empty. Recovery starts even without incoming requests.
- Resource usability, safe durable webhook receipt, and processor execution are distinct internal conditions, not three required public readiness methods. Strict startup does not admit webhook traffic merely because storage works.
- If an internal processor-loop failure stops processing, reject new billing calls, including webhook ingress, until supervised recovery restores the startup conditions above. HTTP requests return 503; trusted server calls fail with [[billingApi#Shared errors|SERVICE_UNAVAILABLE]]. An individual failed or blocked event does not make Synza unavailable. No separate outage-admission mode is selected.
- Admission closure alone does not cancel already admitted work, roll back accepted changes, or authorize replacement operations. Preserve original identities, confirmed progress, and uncertain outcomes under [[stripeExecution#Processing and recovery decisions|recovery rules]]. Failed or uncertain durable webhook receipt still follows the ingress rules.
- On startup failure, creation rejects and Synza cleans up resources it created, not host-managed Jazz. Preserve the startup error and make cleanup failures visible.
- Instance disposal closes admission and stops new processor claims. Let the active processor step finish, then await processor exit. Disposal has no fixed completion bound and need not empty the queue.
- Admitted calls remain owned by their callers. Disposal does not interrupt them or separately stop callback waiting. The host owns request cancellation and process termination; Synza adds no process-wide handlers or cleanup-retry API.
- Processor exit does not prove that caller-owned operations or native database work ended. Coordinate database release with its owner; never close supplied host-managed Jazz.
- Accepted unfinished work remains recoverable when disposal never runs. Cancellation or process termination does not establish local rejection or remote failure. Follow [[stripeExecution#Processing and recovery decisions|processing and recovery rules]].

Successful root Promise creation retains processing for the long-running process lifetime. It exposes no disposal method and installs no process-wide handlers. Generic graceful-shutdown attachment remains unfinished; it is not a prerequisite for basic startup. Effect creation acquires processing in the caller's scope, whose closure invokes cooperative cleanup.

[[appEvents#Dispatch and failures|Callback waiting]] follows its enclosing call or processor step. A pending handler can delay processor disposal; the host bounds its callback work.

Synza manages its processor in both Jazz management modes and never closes the supplied host-managed instance. Startup discovery runs without incoming requests. Internal lifecycle integration remains implementation and verification work.

Verify initialization and internal cleanup across repeated billing operations with one supplied Jazz instance. Synza must preserve host ownership and leave that instance open. This check does not settle duplicate Synza configuration or shared-instance cleanup policy.

A framework or platform integration can coordinate internal cleanup with the host lifecycle. Generic-server shutdown notification remains implementation and verification work under the cleanup rules above. Host-managed Jazz shutdown does not imply coordinated processor cleanup. Do not install process-wide handlers as an assumed contract. Crash recovery must remain correct when graceful cleanup never runs.

For host-managed startup, compose and generate the complete Jazz app first. `createSynza(...)` awaits the supplied Jazz instance's `ready()` internally. The host does not need a separate readiness call. Initialization does not transfer ownership or replace the host's schema or permissions. The host retains control of its Jazz instance.

For Synza-managed startup, `createSynza(...)` initializes the configured Jazz resources, prepares the complete billing app, and starts discovery and processing. All selected startup conditions must succeed before creation resolves.

[[storage#Resource ownership and Effect bridges|Storage ownership]] owns the Effect bridge mechanism and source evidence for preserving observable cleanup failures. These mechanisms do not change the lifecycle guarantees above.

A scoped Effect Layer remains a lifecycle implementation candidate, not a required public interface.

### Jazz lifecycle

Creating a Jazz facade and initializing its resources are separate actions. Management mode assigns resource ownership to Synza or the host.

This example uses Jazz APIs, not Synza lifecycle methods. Generated `app` includes the complete schema and shipped migrations; generated `permissions` covers the app.

```ts
import { createJazz, sqlite } from "jazz-tools/backend";
import { app } from "./jazz.generated";
import permissions from "./jazz.permissions.json" with { type: "json" };

const jazz = createJazz({
  app,
  permissions,
  store: sqlite({ path: "./data/app" }),
});

await jazz.ready(); // Optional eager initialization for direct Jazz use.
// Reuse this instance across backend operations.
```

`createJazz` returns a lazy instance. First use or `ready()` opens or connects to the core and publishes schema, permissions, and shipped migrations together. No separate deployment command is required; migration generation and review remain necessary.

Host-managed Synza must not close the supplied instance. Initialization does not prove acceptance of pending writes; follow [[storage#Jazz transaction acceptance|acceptance rules]].

[[setup#Integration configuration and lifecycle#Synza lifecycle|Synza lifecycle]] manages internal processing independently of Jazz instance ownership; the host does not manage a queue or consumer.

Before incompatible upgrades, the host stops all old billing execution, including processors. Verify schema and [[stripeExecution#Processing and recovery decisions|processing-input compatibility]] before restarting. Roll back only where compatibility is verified.

## Interface completion

Supplied-Jazz startup and host-managed generation have concrete interfaces above. Complete Synza-managed `storage`, optional `platform`, and framework lifecycle wiring.

A backend-client session is not the Jazz backend instance accepted by storage.

Exact worker connection fields, the platform adapter's method interface, and cross-process readiness remain interface completion and verification work. Runtime admission after processor failure follows [[setup#Integration configuration and lifecycle#Synza lifecycle|Synza lifecycle]]. Store capabilities do not establish verified execution support.

[[billingApi#Interface completion|Billing API]] owns the remaining billing method types and wiring. Configuration syntax does not change billing behavior or resource ownership.

## Official documentation

The official Synza documentation must present basic setup before alternatives. These internal contracts are not the public documentation site.

The proposed guide outline starts with four host questions:

1. Where will billing data live?
2. Which payment credentials should Synza use?
3. How does the backend identify Customers and authorize their billing actions?
4. What Plans does the host sell?

This outline selects no plugin syntax. [[storage|Storage]], [[authorization|Authorization]], and [[declarations|Feature and Plan declarations]] own the corresponding requirements; the configuration contract above connects them.

Start with one-import SQLite object configuration, then expose Remote Core, memory, and Vercel store choices in adapter sections or tabs.

Explain management and application-shared versus separate databases on that page. Link deployment guidance for processor hosting and link setup guidance for generation, asynchronous startup, and shutdown. Keep Vercel explicitly proposed until verified; do not present store support as execution support. Public documentation must describe the implemented release when published.
