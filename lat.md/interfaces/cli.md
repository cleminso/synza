# CLI setup

This contract defines scaffolding, generation, storage preparation, hosted listeners, and test replay. [[runtime]] owns integration configuration and runtime lifetime.

## Contents

Read the command boundaries before selecting a setup path.

- [Commands](#commands)
- [Configuration and files](#configuration-and-files)
- [Host-managed generation](#host-managed-generation)
- [Listener configuration](#listener-configuration)
- [Setup paths](#setup-paths)
- [Storage authorization and preview](#storage-authorization-and-preview)
- [Non-interactive approval](#non-interactive-approval)
- [Acceptance scenarios](#acceptance-scenarios)

## Commands

Manual integration remains supported.

| Command                           | Responsibility                                                                                                                                                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `synza init`                      | Scaffold configuration, declarations, credential placeholders, and route wiring. Offer installation of missing dependencies with confirmation. In host-managed mode, also generate the initial billing definitions. |
| `synza generate`                  | Regenerate billing tables and deny permissions without rewriting integration files.                                                                                                                                 |
| `synza status`                    | Check configuration, Jazz connectivity and pending migrations, catalog sync, and configured Stripe connectivity and webhook registration.                                                                           |
| `synza push`                      | Initialize storage using the prepared Jazz bundle, then preview and publish the catalog.                                                                                                                            |
| `synza listen`                    | Configure the dedicated Stripe endpoint and receive retained and new deliveries through the hosted relay.                                                                                                           |
| `synza listen enable`             | Configure collection, then exit without listening.                                                                                                                                                                  |
| `synza listen retry <deliveryId>` | Deliver one retained delivery once, record its result, then exit.                                                                                                                                                   |
| `synza listen -- <command...>`    | Run the listener and application command together; stop the other when either exits.                                                                                                                                |
| `synza listen disable`            | Disable the selected relay and attempt deletion of its dedicated Stripe endpoint; report each result.                                                                                                               |
| `synza replay`                    | Retrieve and deliver one original test event under [[webhookDelivery#Local test replay]].                                                                                                                           |

`init` and `generate` reuse one generation implementation. Initial setup does not require both commands.

`init` does not deploy storage or publish the catalog. `generate` writes definitions, not migrations or database state.

`status` is read-only. Use only checks that can run without initializing storage or changing Stripe resources. If Jazz cannot inspect a store without opening it for initialization, report the affected checks as unavailable. A valid generated app does not prove live storage readiness.

## Configuration and files

Load environment files from the selected project working directory before importing configuration.

Read `.env`, then `.env.local`. Resolve values with this precedence: inherited environment > `.env.local` > `.env`.

Generation itself starts no runtime and requires no working provider credentials. Configuration imports remain trusted executable code.

The host supplies credentials and implements Customer authentication, authorization, and route configuration.

Optional [[simulation|billing simulation]] requires explicit test enablement. It is not a production startup or billing prerequisite.

Preserve host-owned integration files unless replacement is approved. Replace changed generated output only with explicit approval. Keep identical output unchanged.

Setup as a whole is not promised to be atomic. Automatic rollback is not promised.

[[runtime#Integration configuration and lifecycle#Catalog publication configuration]] owns shared publication configuration and resource isolation.

## Host-managed generation

Generate billing definitions before composing the host's complete Jazz app. Keep one whole-app migration history and preserve generated billing permission denials.

`synza generate --config ./billingOptions.ts --output ./schemaBilling.ts` reads shared options. Paths are working-directory relative; defaults are `./billingOptions.ts` and `./billingSchemas.ts`.

Generation reads declarations and Stripe declarations without resolving storage or generated app artifacts. To use a single `billing` export, pass `--config ./billing.ts`. Read `billing.options` without calling `ready()`. The module must load before the generated Jazz app exists.

Select named `billingOptions`, then named `billing`, then the default export. An invalid selected export fails without fallback. Missing files, failed imports, or invalid configuration must not replace output. Do not import `billing.ts` as a fallback.

Output imports Jazz schema builders and exports collected Core and Stripe `tables` and explicit deny `permissions`. It creates no second app or migration history. Preserve supported native table semantics; reject unsupported definitions before replacing output.

```ts
import { schema as s } from "jazz-tools";
import {
  tables as billingTables,
  permissions as billingRules,
} from "./schemaBilling";

export const schema = s.defineSchema({
  ...billingTables,
  ...hostTables,
});

export const permissions = schema.definePermissions({
  ...billingRules,
  ...hostRules,
});
```

Keep table names distinct: object spread overwrites duplicate keys rather than combining them. Every table needs permission rules. Preserve denied direct client billing reads and writes under [[authorization#Native data access]].

Regeneration replaces generated output, not host composition. Keep manual customization outside generated files. Generated permission output warns against manual edits and requires preservation of billing denials.

For an existing store, preserve the current schema snapshot before definition changes. Review whole-app migrations, resolve generated placeholders, and run native Jazz generation. Runtime imports the generated app and bindings, not schema-authoring modules.

Keep the complete generated app, permission JSON, and bindings together. Included migrations run through native Jazz initialization; Synza adds no separate migration runner or independent billing migration history.

See [[runtime#Storage support and compatibility]] for billing checks and storage readiness.

## Listener configuration

`listen` configures optional hosted forwarding. It does not replace direct host-managed Stripe delivery.

`listen enable` performs the same relay and endpoint setup without opening a listener or delivering events. Collection remains active after exit.

Load configuration and verify the Stripe account and test/live mode. Reuse a protected persistent device token to find or create that device's authorized relay in the same scope.

Manage only the relay's dedicated Stripe endpoint. Set the [[stripe#Integration scope and API version|snapshot version]] at creation. Update the relay URL and [[webhook#Supported events|required events]] in place. Replace the endpoint if the version changes.

The [Stripe API](https://docs.stripe.com/api/webhook_endpoints/object) returns the signing secret only at creation. If the relay lacks the secret for an existing endpoint, fail setup. The operator must restore the secret before reuse. Show it only in explicit configuration output, never in diagnostics.

[[webhookDelivery#Stored delivery authentication]] owns secret custody and the separate destination transport secret. Protect device tokens and signing credentials from disclosure. Retain no Stripe API credential in the relay merely to forward events.

`listen --retry <window>` defaults to `5m`. `0` or `none` disables automatic failed retry, not missed-delivery replay. [[webhookDelivery#Delivery results and replay]] owns selection and acknowledgment.

`listen retry <deliveryId>` selects one retained delivery, including a previously successful delivery. Use the configured direct handler or `--forward-to` destination through the same authenticated transport.

`listen -- <command...>` coordinates the listener and application command. When either exits, stop the other and follow listener shutdown below. The two processes must not open the same SQLite directory; use `--forward-to` when the application owns that store.

Stopping the listener closes its stream and stops new local deliveries. Wait for active local delivery attempts before closing owned billing resources; do not close a supplied billing instance. Interrupted attempts can remain uncertain.

Stopping leaves the Stripe endpoint and relay collection active. `listen disable` separately attempts endpoint deletion and disables the relay. Report partial failure; do not claim that Stripe delivery stopped if deletion is unconfirmed.

Automatic registration applies only to the explicitly selected relay endpoint. Ordinary host-managed ingress follows [[stripe#Integration scope and API version]].

## Setup paths

Jazz management determines who supplies the complete app and migration history.

For Synza-managed storage:

```text
init → push
```

The host supplies [[runtime#Integration configuration and lifecycle#Store examples|inline storage options]]. Synza supplies its generated app, permissions, and migration history. The host does not generate a schema.

For host-managed Jazz:

```text
init → manually compose tables and permissions
     → native Jazz preparation → push
```

The host retains one complete app and migration history. Preserve generated billing permission denials during composition.

After a schema-affecting package or Stripe integration change in host-managed setup, regenerate the whole app's Jazz bindings. This includes changes to required relationships, even when no stored column changes. Synza rejects obsolete relationships at startup.

```text
generate → review/create whole-app migrations when required
         → jazz-tools generate → push
```

Ordinary catalog changes require `push`, not schema generation, unless table definitions also changed. [[runtime#Storage support and compatibility]] owns supported stores and readiness.

## Storage authorization and preview

Storage deployment authorization precedes initialization. Catalog confirmation does not authorize earlier storage changes.

`push` uses prepared artifacts. It does not author host migrations. Synza adds no separate migration runner. For Memory, use [[runtime#Integration configuration and lifecycle#Catalog publication configuration|programmatic publication]] instead.

Native Jazz initialization publishes the prepared schema, permissions, and migrations. Retry interrupted initialization with the same prepared bundle. Failure does not prove that storage preparation was undone.

A catalog-only preview follows [[publishCatalog#Before push]]. It can still publish the prepared Jazz schema, permissions, and migrations. Disclose possible storage writes before invocation. Catalog cancellation does not undo storage preparation.

## Non-interactive approval

`--yes` supplies non-interactive approval for the selected command and mode.

| Command          | Approval covers                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `init --yes`     | Selected dependency installation and scaffold writes, including explicitly approved replacements. |
| `generate --yes` | Replacement of generated output.                                                                  |
| `push --yes`     | Storage preparation and catalog publication, within the selected mode.                            |

Prior host storage authorization applies with or without `--yes`, including catalog-only preview. `--yes` is not mandatory for storage preparation or preview.

No additional approval command or mandatory separate prompt is required.

## Acceptance scenarios

These scenarios distinguish command boundaries.

| Scenario                                                                        | Required observation                                                                                                                                                                                        |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run `init` for host-managed Jazz with credential placeholders                   | Write integration files and initial billing definitions without requiring working provider credentials. Deploy no storage and publish no catalog. No separate `generate` is needed before host composition. |
| Run `generate` after changing Stripe table definitions                          | Update billing tables and deny permissions. Preserve integration files and database state; author no migrations.                                                                                            |
| Generate before host-managed app artifacts exist                                | Read declarations and Stripe declarations without resolving the app or opening storage.                                                                                                                      |
| Run `status` before storage is ready                                            | Report what can be checked without preparing storage. Do not report unverified catalog sync as success.                                                                                                     |
| The same variable exists in the inherited environment, `.env.local`, and `.env` | Configuration imports see the inherited value. Without an inherited value, `.env.local` wins.                                                                                                               |
| Setup encounters a host-edited integration file or unchanged generated output   | Preserve the host file without replacement approval. Leave identical generated output unchanged.                                                                                                            |
| Run catalog-only preview with `--yes` under prior storage authorization         | Make no catalog or Stripe writes. The prepared Jazz schema, permissions, and migrations can still be published.                                                                                             |
| Decline catalog publication after authorized storage initialization             | Publish no catalog changes. Do not undo the authorized storage initialization.                                                                                                                              |
| Start `listen` again for the same device, account, and mode                     | Reuse the authorized relay and its compatible endpoint if the relay has the signing secret.                                                                                                                 |
| Run `listen enable`                                                             | Configure collection and exit without listening or delivering events.                                                                                                                                       |
| Either process exits during `listen -- <command...>`                            | Stop the other process. Follow listener shutdown without disabling collection.                                                                                                                              |
| Stop the listener with pending relay deliveries                                 | Stop local delivery and preserve offline collection. Do not delete the Stripe endpoint or close supplied billing resources.                                                                                 |
| Disable the relay but endpoint deletion fails or is uncertain                   | Report the relay and endpoint results separately. Do not claim complete remote disablement.                                                                                                                 |
