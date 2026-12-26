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
| `synza init`                      | Scaffold server, client, catalog, credential placeholders and routes. Offer to install missing dependencies. Explain manual Jazz composition for host-managed storage. |
| `synza status`                    | Report read-only checks. Use `--json` for structured output. |
| `synza push`                      | Prepare Jazz storage, preview the catalog, then publish if approved. Use `--preview` to skip publication. |
| `synza listen`                    | Configure the dedicated Stripe endpoint and receive retained and new deliveries through the hosted relay.                                                                                                           |
| `synza listen enable`             | Configure collection, then exit without listening.                                                                                                                                                                  |
| `synza listen retry <deliveryId>` | Deliver one retained delivery once, record its result, then exit.                                                                                                                                                   |
| `synza listen -- <command...>`    | Run the listener and application command together; stop the other when either exits.                                                                                                                                |
| `synza listen disable`            | Disable the selected relay and attempt deletion of its dedicated Stripe endpoint; report each result.                                                                                                               |
| `synza replay <eventId> --forward-to <url>` | Retrieve and deliver one original test event under [[webhookDelivery#Local test replay]]. |

`init` detects the framework and package manager. Use route templates for supported layouts. Otherwise explain how to mount the handler. Allow `--no-install`. Do not deploy storage or publish the catalog.

Offer only missing dependencies for the selected integration. Use the package peer requirements. Check production, development, peer and optional declarations by name. Do not check or change declared versions.

`status` reports the environment and configuration without secrets. Never initialize storage or change Stripe resources. Report inconclusive checks as unavailable, not failed.

- **Host-managed Jazz:** Run `jazz-tools generate --check` locally. Use `--schema-dir` to select the schema directory. A nonzero exit means failure. If the tool cannot start, report unavailable.
- **Live storage:** Local files do not prove Jazz connectivity, migration status, or catalog sync. Leave remote migration checks to Jazz. Do not query Jazz administration endpoints.
- **Stripe:** List webhook endpoints only if account and mode match. An enabled endpoint with the pinned API version does not prove the destination.

For automation, `check` and `check schema` must fail if a required check fails or cannot run.

## Configuration and files

Load environment files from the selected project working directory before importing configuration.

Read `.env`, then `.env.local`. Resolve values with this precedence: inherited environment > `.env.local` > `.env`.

Resolve `--config` relative to `--cwd`. Otherwise discover `billing.ts` or separate `billingOptions.ts` in conventional project directories. Prefer the server when both files are together. Report ambiguous locations before import. Select named `billingOptions`, named `billing`, then default. Read the instance's options without starting it. Never fall back after a load or validation failure.

Scaffolding and native schema generation need no working provider credentials. Configuration imports remain trusted executable code.

The host supplies credentials and implements Customer authentication, authorization, and route configuration.

Optional [[simulation|billing simulation]] requires explicit test enablement. It is not a production startup or billing prerequisite.

Keep identical files unchanged. Require explicit approval to replace host files or changed generated output. `init --replace <path>` selects one project-relative scaffold file.

Setup can partially succeed. Do not assume automatic rollback.

[[runtime#Integration configuration and lifecycle#Catalog publication configuration]] owns shared publication configuration and resource isolation.

## Host-managed generation

Compose the exported tables and permissions directly in the host's Jazz schema. Jazz owns generation and the whole-app migration history. Do not import the billing runtime into the schema.

```ts
import { schema as s } from "jazz-tools";
import {
  tables as billingTables,
  permissions as billingRules,
} from "@synza/stripe/schema";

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

Keep manual customization outside generated files.

For an existing store, preserve the current schema snapshot before definition changes. Review whole-app migrations, resolve generated placeholders, and run native Jazz generation. Runtime imports the generated app and bindings, not schema-authoring modules.

Keep the complete generated app, permission JSON, and bindings together. Included migrations run through native Jazz initialization; Synza adds no separate migration runner or independent billing migration history.

See [[runtime#Storage support and compatibility]] for billing checks and storage readiness.

## Listener configuration

`listen` configures optional hosted forwarding. It does not replace direct host-managed Stripe delivery.

`replay` is independent of the relay. Specify the complete local webhook URL. Use `NODE_ENV=development` or `NODE_ENV=test`, a test `STRIPE_SECRET_KEY` and the local handler's `STRIPE_WEBHOOK_SECRET`. Confirm before retrieval. The CLI does not open billing storage.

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

Jazz management determines who supplies the complete app and migration history. `init --storage host` uses the application's Jazz backend and generated app. `sqlite` and `remote` select Synza-managed Jazz.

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
review/create whole-app migrations when required
         → jazz-tools generate → push
```

Ordinary catalog changes require `push`, not schema generation, unless table definitions also changed. [[runtime#Storage support and compatibility]] owns supported stores and readiness.

## Storage authorization and preview

Authorize storage deployment before initialization, including for `push --preview`. Catalog approval does not authorize storage changes.

`push` uses the prepared Jazz bundle. It does not create host migrations. For Memory, use [[runtime#Integration configuration and lifecycle#Catalog publication configuration|programmatic publication]].

Before running `push`, disclose that Jazz can publish the schema, permissions, and migrations. A failed run can leave storage changes in place. Retry interrupted initialization with the same bundle.

[[publishCatalog#Before push|Catalog preview]] makes no catalog or Stripe writes. Cancelling publication does not undo storage preparation.

## Non-interactive approval

`--yes` supplies non-interactive approval for the selected command and mode.

| Command          | Approval covers                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `init --yes`     | Selected dependency installation and scaffold writes, including explicitly approved replacements. |
| `push --yes`     | Storage preparation and catalog publication. With `--preview`, storage preparation only. |
| `replay --yes`   | Retrieve one original test event and deliver it once to the specified local webhook. |

`--yes` is optional. It does not replace prior host authorization. No separate approval command or extra prompt is required.

## Acceptance scenarios

These scenarios distinguish command boundaries.

| Scenario                                                                        | Required observation                                                                                                                                                                                        |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run `init` for host-managed Jazz with credential placeholders                   | Write integration files and explain manual composition. Do not require working credentials, open storage or publish the catalog. |
| Generate the host app before storage exists | Native Jazz generation includes Core and Stripe definitions and denies direct billing access. |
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
