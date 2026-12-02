# Setup and lifecycle

Configure Synza's integration, generate host-managed Jazz definitions, and connect resource startup and shutdown. These contracts apply to both Jazz management modes.

## Table of contents

Read the integration contract before choosing generation and lifecycle wiring.

- [Integration configuration and lifecycle](#integration-configuration-and-lifecycle)
  - [Storage and platform configuration](#storage-and-platform-configuration)
  - [Package-integration interfaces](#package-integration-interfaces)
  - [Store examples](#store-examples)
  - [Plugin configuration](#plugin-configuration)
  - [Catalog publication configuration](#catalog-publication-configuration)
  - [Host-managed generation](#host-managed-generation)
  - [First principles](#first-principles)
  - [Synza lifecycle](#synza-lifecycle)
  - [Jazz lifecycle](#jazz-lifecycle)
- [Interface completion](#interface-completion)
- [Official documentation](#official-documentation)

## Integration configuration and lifecycle

Synza supports host-managed Jazz and Synza-managed storage. The same billing API applies to both modes.

[[storage#Storage modes|Storage]] defines who manages resources. [[storage#Store options|Store options]] lists the independent store choices and their runtime and credential requirements.

- `storage` receives either an existing Jazz instance or a Synza storage configuration object under the contract below. [[storage#Storage modes|Storage modes]] assigns schema and resource ownership.
- [[storage#Store options|Store options]] owns placement, credentials, and persistence requirements. Synza does not provision a remote core or issue its credentials.
- The host supplies the integration's server-side API credential and one webhook signing secret through the Stripe plugin below. Stripe uses one snapshot registration and one route through `billing.handler(request)`. [[stripe#Integration scope and API version|Stripe integration]] owns the registration and version requirements.
- The host supplies [[declarations|Feature and Plan declarations]] through `plans`.
- The host can supply an optional `on` map for [[appEvents|app events]]. That contract owns lifecycle triggers, named and catch-all handlers, and best-effort delivery limits.
- Server-only Jazz needs neither `authenticate` nor a mounted `/jazz` endpoint. Customer-scoped billing HTTP endpoints require host authentication, Customer resolution, and action authorization under [[authorization#Host boundary|Authorization]].

`billing.handler(request)` is the sole host-facing Synza billing HTTP entry point, including webhook ingress. Host configuration exposes no enqueue callback, consumer method, standalone webhook handler, or queue-provider configuration.

[[deployment|Deployment]] owns the selected long-running target. [[vercelAdapter|Vercel adapter]] records the proposed platform integration. [[stripeExecution#Processing and recovery decisions|Stripe execution]] owns internal processing and recovery.

### Storage and platform configuration

One required `storage` field selects Jazz management. Optional `platform` is the target integration with the host's execution platform.

This target shape is not the complete billing configuration. `platform` is not implemented; its method interface remains open.

```ts
import type { Jazz } from "jazz-tools/backend";

type StorageAndPlatformOptions = {
  storage: Jazz | SynzaStoreConfig;
  platform?: SynzaPlatformAdapter;
};
```

Supply an existing `Jazz` instance for host-managed Jazz. Supply a `"sqlite"`, `"remote"`, or `"memory"` configuration for Synza-managed Jazz. [[vercelAdapter#Configuration proposal|Vercel configuration]] remains proposed.

Synza translates each configuration object through Jazz's matching native factory. Reuse Jazz option types, validation, and defaults instead of implementing another storage engine. Native `JazzStore` descriptors are an internal translation result, not this host input contract.

The table defines the basic configuration fields, not exhaustive TypeScript declarations. Preserve supported optional Jazz settings with their native types; do not expose internal SDK test hooks as Synza options.

| `type`     | Basic fields                                                        | Meaning                                                                                        |
| ---------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `"sqlite"` | `path: string`                                                      | Durable directory for the embedded core.                                                       |
| `"memory"` | None                                                                | Disposable embedded core.                                                                      |
| `"remote"` | `url: string`, `appId: string`, and `secret` or `backendCredential` | Connect to an existing core. A credential callback returns `string` or `Promise<string>`.      |

Basic Synza-managed setup requires no Jazz factory import or `synza/storage` entry point. Jazz remains a dependency.

`SynzaPlatformAdapter` covers entrypoint wiring, lifecycle, connections, and deployment templates. It is not a Jazz store adapter. Without it, use the long-running backend lifecycle below.

The root `createSynza(...)` is asynchronous. It initializes resources and starts discovery and processing before returning the billing instance. [[setup#Integration configuration and lifecycle#Synza lifecycle|Synza lifecycle]] owns startup conditions, failure cleanup, and shutdown.

For supplied Jazz, the host also supplies `app` from its complete `jazz.generated` module. Use the same app that configures Jazz. Synza checks required billing definitions, not arbitrary app/instance association. The host owns correct pairing.

Expected billing metadata, initialization callbacks, operation binding, and processor controls are not host configuration. [[setup#Integration configuration and lifecycle#Package-integration interfaces|Package-integration interfaces]] define permitted package access.

Internal binding follows [[boundaries#Execution layers|core operation ownership]] and shares Effect/Promise operations over initialized, schema-compatible storage. Runtime owns processor readiness, admission, and cooperative disposal; Stripe owns discovery and dispatch.

For supplied Jazz, validate required billing schema compatibility before admission; do not reconfigure the host's store or promise a runtime permissions audit. The host preserves generated permission denials.

For managed storage, the host supplies store configuration, Plans, and provider credentials. Synza ships the generated billing app, permissions, and migration history. The host supplies no `app` and runs no Jazz schema generation.

Synza checks configured table compatibility, creates Jazz, awaits readiness, and starts processing before creation returns. [[setup#Integration configuration and lifecycle#Synza lifecycle|Synza lifecycle]] defines shutdown and resource cleanup. Startup does not compile a schema.

### Package-integration interfaces

Cohesive, named subpath exports expose billing contracts to integration packages. They are public package APIs, not additional host configuration.

The [Synza export map](../../packages/synza/package.json) defines available entry points. `/http` is server-only. `/jazz` supplies tables, permissions, and transaction contracts. `/plugin` supplies plugin preparation and processor definitions.

Stripe and CLI use Synza package APIs instead of cross-package source imports. Binding and runtime remain unexported. Cross-package test helpers use exact Vitest aliases with matching compiler paths; they are not package APIs or plain-Node aliases.

Production uses native package resolution. Package-local aliases do not enforce cross-package privacy. [Setup work](../../todo.md/setup.md) owns execution evidence and installed-package validation gaps.

### Store examples

The host writes `billing.ts` and exports its server instance. These examples share [[setup#Integration configuration and lifecycle#Plugin configuration|billing options]]; managed setup can also keep those options inline.

Basic Synza-managed SQLite setup:

```ts
import { createSynza } from "synza";
import { billingOptions } from "./billingOptions";

export const billing = await createSynza({
  ...billingOptions,
  storage: { type: "sqlite", path: "./data/billing" },
});

// Mount billing.handler(request) in the host's HTTP server.
```

SQLite is the basic official-documentation example, not an implicit store selection. Use a durable directory for production.

Host-managed Jazz, using an application database or a separate host-managed billing database:

```ts
import { createSynza } from "synza";
import { billingOptions } from "./billingOptions";
import { jazz } from "./jazz.server";
import { app } from "./jazz.generated";

export const billing = await createSynza({ ...billingOptions, storage: jazz, app });

// Admit billing traffic after creation completes.
```

Here `jazz` is the host's configured instance. Follow host-managed generation below before runtime initialization.

Remote Core, with values supplied by the host's core operator:

```ts
import { createSynza } from "synza";
import { billingOptions } from "./billingOptions";

export const billing = await createSynza({
  ...billingOptions,
  storage: { type: "remote", url, appId, secret },
});
```

For workload authentication, supply `backendCredential` instead of `secret`:

```ts
export const billing = await createSynza({
  ...billingOptions,
  storage: { type: "remote", url, appId, backendCredential },
});
```

The host supplies a callback returning a fresh accepted token. Synza manages the connection, not remote infrastructure or credential issuance.

Disposable development or tests:

```ts
import { createSynza } from "synza";
import { billingOptions } from "./billingOptions";

export const billing = await createSynza({ ...billingOptions, storage: { type: "memory" } });
```

Memory authority cannot establish recovery after process loss.

### Plugin configuration

The host creates its server instance in `billing.ts`. Shared declarations can live in `billingOptions.ts`. Package-owned plugin factories declare contributions without opening storage or requesting provider work.

`SynzaConfig` contains Plans, plugins, callbacks, return policy, and optional HTTP configuration. It requires neither `storage` nor `app`. Export shared declarations as `billingOptions`. Keep the server instance, database, and generated app out of this module's import graph.

HTTP configuration uses `basePath` (default `/synza`), `identify`, and `approvedRequestOrigins`. The base path is a root-relative path without query, fragment, encoded segments, or dot segments. A trailing slash is removed. `/` mounts commands below `/api` and webhooks at `/webhook`.

`identify` follows [[billingApi#Customer resolution]]. Request-origin approval follows [[authorization#Host boundary#HTTP controls]]. Neither field changes trusted server calls or webhook authentication.

```ts
import type { SynzaConfig } from "synza";
import { stripe } from "@synza/stripe";
import { plans } from "./product";

export const billingOptions = {
  plans,
  plugins: [stripe({
    apiKey: process.env.STRIPE_SECRET_KEY!,
    signingSecret: process.env.STRIPE_WEBHOOK_SECRET!,
  })],
} satisfies SynzaConfig;
```

Host-managed generation imports `billingOptions.ts`; managed setup requires no generation.

Routes import the server instance, not its options:

```ts
import { billing } from "./billing";

export const POST = (request: Request) => billing.handler(request);
```

Trusted server code uses the same instance for billing methods. The CLI never generates `billing.ts` or assembles its runtime.

Use `plugins: [stripe({ apiKey, signingSecret })]` with the Stripe factory from `@synza/stripe`. Exactly one payment provider is required in both storage modes. Other plugin roles must not replace that provider or core commands.

Factories return plain contributions: identifier, tables, and payment capabilities. The provider supplies the generated managed app privately. Core resolves contributions before startup.

Reject duplicate plugin identifiers, table-name collisions, and multiple payment providers. Core owns startup, admission, operation binding, and processor lifetime. Stripe supplies its tables, provider capabilities, webhook ingress, and processor implementation.

The host passes Plan declarations as `plans`. Creation validates declarations but does not retain or publish the catalog. Dashboard execution and a plugin-authoring SDK are outside the implemented interface.

Both storage modes expose the [[billingApi|server methods]], Customer HTTP commands, and Stripe webhook ingress.

### Catalog publication configuration

The same options module supplies declarations to generation and publication. A named `publicationTarget` export selects the publication database without importing the server instance.

For Synza-managed storage, export its store configuration. Reuse the same value in runtime configuration:

```ts
import type { PublicationTarget } from "synza";

export const publicationTarget = {
  type: "sqlite",
  path: "./data/billing",
} satisfies PublicationTarget;
```

For host-managed Jazz, export a lazy function returning native Jazz creation options. Reuse the host's complete generated app, permissions, and store selection. Do not return an existing Jazz or billing instance:

```ts
import type { PublicationTarget } from "synza";

export const publicationTarget = (async () => {
  const [{ app }, { default: permissions }, { sqlite }] = await Promise.all([
    import("./jazz.generated"),
    import("./jazz.permissions.json", { with: { type: "json" } }),
    import("jazz-tools/backend"),
  ]);
  return { app, permissions, store: sqlite({ path: "./data/app" }) };
}) satisfies PublicationTarget;
```

Generation does not invoke this function. Keep generated-artifact imports inside it so generation can run before those artifacts exist. Configuration imports still execute trusted host code.

Publication creates and closes its own connection in both modes, including after failure or interruption. It does not start billing processing. It validates billing compatibility before readiness and does not invoke provider runtime preparation. The provider supplies catalog operations through its captured credentials; the host adds no separate Stripe client configuration.

For SQLite, stop the application and release its directory before running the command. Publication does not support opening the same directory in another process. Remote storage still requires the host's complete generated app; a backend-client session is not a native Jazz configuration.

Synza does not author host migrations. Jazz readiness applies the supplied generated app and included migrations under [[setup#Integration configuration and lifecycle#Jazz lifecycle|Jazz lifecycle]]. [[publishCatalog#Goal and invocation|Publication]] owns preview, confirmation, and catalog effects.

### Host-managed generation

Synza's CLI generates native table definitions and explicit permission denials in one local module. The host composes one complete Jazz app and keeps its whole-app migration history.

`synza generate --config ./billingOptions.ts --output ./schemaBilling.ts` reads shared declarations and writes the billing fragment. Both paths are relative to the working directory. Defaults are `./billingOptions.ts` and `./billingSchemas.ts`.

The CLI selects the named `billingOptions` export first. If absent, it accepts a named `billing` configuration export, then a default export. An invalid selected export fails; it does not fall through to another export.

Missing files, import failures, and invalid configuration fail without replacing output. The CLI does not select `billing.ts` when the options module is missing.

Identical output is unchanged; replacing different output requires `--yes`.

The output imports only Jazz schema builders. It exports `tables` containing Core and configured plugin definitions, then explicit deny `permissions` for every collected table. The host imports this local module, not package schema entry points. Generation creates neither a second app nor a migration history.

Generation preserves scalar, string-enum, JSON, and native string-array columns, optionality, literal defaults, references, relations, indexes, branching, and retention. Other arrays, payload enums, merge strategies, computed fields, and transforms fail before output replacement.

The CLI imports shared options, validates declarations and plugin contributions, and collects their tables. It does not invoke `createSynza` or provider preparation. Configuration imports execute trusted host code; the host keeps runtime dependencies out of the generation input.

Shared options let generation run without a Jazz instance or generated host artifacts. Generate the billing fragment before importing it into host schema composition. Missing imports fail directly; Synza does not scaffold host artifacts or intercept imports. Host configuration imports can have side effects.

Check required billing column representations, nullability, defaults, references, relations, indexes, retention, and branching against the supplied app. Required fields retain their untransformed generated representations. Permit unrelated host tables and their transforms. Additional billing columns must be nullable or have defaults, so existing inserts can omit them. This is not a whole-app identity or permissions audit.

The host composes the generated `tables` and `permissions` through Jazz schema-authoring APIs:

```ts
import { schema as s } from "jazz-tools";
import { tables as billingTables, permissions as billingRules } from "./schemaBilling";

export const schema = s.defineSchema({
  ...billingTables,
  ...hostTables,
});

export const permissions = schema.definePermissions({
  ...billingRules,
  ...hostRules,
});
```

Keep table names distinct: object spread overwrites duplicate keys, and permission spread replaces rules for the same table rather than combining them.

Every table needs a permission entry. Generated billing rules deny every direct client read and write under [[authorization#Native data access|the server-only billing boundary]]. Host composition must preserve those denials. An empty entry denies every operation; an omitted operation is denied. Compose rules through the complete schema's permission builder.

Regeneration replaces generated files; it does not merge manual edits. Keep customization in generation inputs and host composition, outside generated files.

Generated billing permission files must include this warning:

```text
Generated by Synza. Do not edit this file. Regenerate it through Synza tooling.
Preserve these billing permission denials when composing application permissions.
```

Jazz validates the supplied permission definitions and enforces the resulting rules. This does not prove that the host preserved Synza's denials. Synza supplies the generated rules; the host owns their preservation. A warning does not prevent host changes.

For an existing store, preserve the current schema snapshot before upgrading packages or changing definitions. Regenerate the billing module to capture package definition changes before reviewing whole-app migrations.

Run Synza generation after configuration or package changes. Review the complete app's schema changes, run `jazz-tools migrations create --name <name>`, resolve every generated `TODO`, then run `jazz-tools generate`. Each app's owning project checks source freshness during its build with `jazz-tools generate --check --schema-dir <project>`.

Runtime code imports `app` and row types from `jazz.generated` and permissions from `jazz.permissions.json`, not authoring `schema.ts`. Jazz generates `jazz.app.json`, `jazz.permissions.json`, and bindings. Keep those artifacts together; do not edit them by hand. Migrations are included in the generated app, not mounted through `migrations/index.ts` or an explicit `{ migrations }` option.

Jazz's native project-level freshness validation remains unchanged. Hosts already using Jazz compose billing into their complete app and supply the instance. Synza-managed setup supplies the billing app for hosts without an existing Jazz app; independent app coexistence is not a required setup path.

Synza checks required billing compatibility before acquiring storage. Native permission validation can create the SQLite directory before rejecting invalid rules; it does not guarantee a side-effect-free preflight.

Do not merge an independent Synza migration history into the host app. Generate and check the complete app, not unresolved Synza schema fragments.

Jazz's [generation contract](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/packages/jazz-tools/CHANGELOG.md) and [Better Auth example](https://github.com/garden-co/jazz/blob/5eeabfa1033cb57557fee39f4807c41123e25fef/examples/auth-betterauth-chat/schema.ts) establish the assembly pattern. The [configured-host check](../../packages/cli/test/integration.test.ts) exercises Synza generation, native Jazz generation, and Promise startup without prior migrations or data. It does not prove migration-history preservation or an existing-store upgrade. It uses memory storage and a Stripe transport double, not a live provider.

### First principles

Four things are separate.

- Server process: runs your application.
- Synza processor: a background loop inside that process. It handles retained billing work.
- Jazz instance: holds database connections, file handles, and other resources.
- Billing data: stored on disk or in a remote core.

Closing Jazz releases resources; it does not delete durable billing data. Memory storage is temporary and keeps its data only in memory.

### Synza lifecycle

Synza owns its processor in both modes. Storage ownership determines who closes Jazz.

Reuse one billing instance across requests. Its processor waits when idle, keeping Jazz and webhook admission open. Idle waiting is not shutdown.

- Await `createSynza(...)` before admitting billing traffic. It resolves when required resources are usable, startup discovery is active, and the processor has started; the backlog need not be empty. Recovery starts even without incoming requests.
- Resource usability, safe durable webhook receipt, and processor execution are distinct internal conditions, not three required public readiness methods. Strict startup does not admit webhook traffic merely because storage works.
- Synza handles read-only discovery recovery internally. Reject new billing calls, including webhook ingress, while discovery is unavailable; reopen admission only after a complete successful discovery scan. HTTP requests return 503; trusted server calls fail with [[billingApi#Shared errors|SERVICE_UNAVAILABLE]]. An individual failed or blocked event does not make Synza unavailable. [[stripeExecution#Processing and recovery decisions|Stripe execution]] owns finite startup retries, continued running probes, and terminal failures. The host does not supervise a billing worker.
- Admission closure alone does not cancel already admitted work, roll back accepted changes, or authorize replacement operations. Preserve original identities, confirmed progress, and uncertain outcomes under [[stripeExecution#Processing and recovery decisions|recovery rules]]. Failed or uncertain durable webhook receipt still follows the ingress rules.
- Failed or interrupted startup releases Synza-created resources, not supplied Jazz. Preserve the original failure and report cleanup failures under [[storage#Resource ownership and Effect bridges|storage ownership]].
- Admitted billing calls and HTTP/webhook handlers keep caller context and cancellation. Synza waits for their execution and cleanup; the host need not drain billing calls first.
- Scope closure rejects new calls and processor claims, waits for active processor work and admitted calls, then closes Synza-managed Jazz. Supplied Jazz stays open. Cleanup has no fixed completion bound and need not empty the queue.
- The host owns its HTTP server, arbitrary application work, request cancellation, and process termination. Initiate scope closure outside admitted billing calls; closing from an admitted call can wait for itself.
- An interrupted Effect can leave an external SDK Promise running. Draining admitted calls does not prove remote cancellation or rollback.
- Accepted unfinished work remains recoverable when disposal never runs. Cancellation or process termination does not establish local rejection or remote failure. Follow [[stripeExecution#Processing and recovery decisions|processing and recovery rules]].

Promise creation accepts an optional runtime-only `onShutdown` registration hook. Synza supplies an awaitable shutdown callback; the host registers it with its lifecycle and returns an optional synchronous unregister function. This is not an app-event callback.

Registration runs before storage acquisition and must return synchronously. A host that is already stopping can invoke the callback during registration. Creation then rejects without admitting billing traffic. Registration failure prevents startup.

The host invokes and awaits the callback outside admitted billing calls. It interrupts pending startup or closes the running scope, then waits for cleanup. Concurrent and repeated calls share completion and cleanup failure; they do not retry release.

Failed startup removes the registration. Cleanup also attempts registration removal after resource release; removal failure remains observable. If registration throws before returning an unregister function, the host owns removal of any registration it retained.

```ts
const billing = await createSynza({
  ...billingOptions,
  storage: { type: "sqlite", path: "./data/billing" },
  onShutdown: (shutdown) => hostLifecycle.registerShutdown(shutdown),
});
```

`hostLifecycle.registerShutdown` is the host's API, not a Synza export. The host stops HTTP admission, awaits Synza cleanup, then releases host-owned resources such as supplied Jazz.

Promise instances expose `close(): Promise<void>` for the same shutdown operation. Call it outside admitted billing calls.

Without registration or an explicit close, successful Promise creation keeps processing for the server process lifetime. Synza adds no process-wide handlers. Effect creation uses the caller's scope instead; closing that scope runs cleanup.

[[appEvents#Dispatch and failures|Callback waiting]] follows its enclosing call or processor step. A pending handler can delay scope cleanup; the host bounds its callback work.

`createSynza(...)` awaits supplied Jazz readiness internally. The host needs no separate `ready()` call. Initialization does not transfer ownership or replace the host's schema or permissions.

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

**Open review:** how must upgrades handle pending request recipes, pinned API semantics, and stored schemas? Recovery of pending work across incompatible upgrades remains unverified. The shutdown and rollback requirements above still apply. See [[stripeSchema#Stripe tables#Retained request context|schema context]]. [Setup work](../../todo.md/setup.md) owns the review.

## Interface completion

Platform adapters remain targets. Promise hosts call `close()` or register shutdown through `onShutdown`; Effect hosts close their scope. [Setup work](../../todo.md/setup.md) tracks implementation gaps and native compatibility limits.

Private source-package exports do not establish standard Node installation support. The release build and installed-package check remain tracked in [Setup work](../../todo.md/setup.md); do not substitute source-workspace checks for that guarantee.

A backend-client session is not the Jazz backend instance accepted by storage.

Complete the platform adapter methods, worker connection fields, and cross-process readiness. A host integration initiates scoped cleanup and coordinates host-owned work without process-wide handlers. Basic startup does not require that integration.

[[billingApi#Interface completion|Billing API]] owns its public type contract and links remaining validation. Configuration syntax does not change billing behavior or resource ownership.

## Official documentation

The official Synza documentation must present basic setup before alternatives. These internal contracts are not the public documentation site.

The proposed guide outline starts with four host questions:

1. Where will billing data live?
2. Which payment credentials should Synza use?
3. How does the backend identify Customers and authorize their billing actions?
4. What Plans does the host sell?

This outline selects no plugin syntax. [[storage|Storage]], [[authorization|Authorization]], and [[declarations|Feature and Plan declarations]] own the corresponding requirements; the configuration contract above connects them.

Start with one-import SQLite object configuration, then explain Remote Core and memory alternatives. Link proposed platform options separately.

Explain management and shared versus separate databases. Link processor hosting, generation, startup, and shutdown guidance. Public documentation must describe the implemented release and distinguish proposed support.
