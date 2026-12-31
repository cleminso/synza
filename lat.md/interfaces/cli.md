# CLI setup

This contract defines scaffolding, generation, storage preparation, local listening and test replay. [[runtime]] owns integration configuration and runtime lifetime.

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

Manual integration remains supported. Running `synza` without a command shows help and succeeds. Reject invalid `--forward-to` URLs before configuration import.

The `synza` package supplies the `synza` executable. Support `npx synza init` and `pnpm dlx synza init` without a separate CLI installation.

| Command                           | Responsibility                                                                                                                                                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `synza init`                      | Scaffold server, client, catalog, credential placeholders and routes. Offer to install missing dependencies. Explain manual Jazz composition for host-managed storage. |
| `synza status`                    | Report read-only checks. Use `--json` for structured output. |
| `synza push`                      | Prepare Jazz storage, show pending catalog changes, then publish if approved. |
| `synza listen --forward-to <url>` | Forward new test events through [[webhookDelivery#Local listening]] using Stripe CLI. |
| `synza replay <eventId> --forward-to <url>` | Retrieve and deliver one original test event under [[webhookDelivery#Local test replay]]. |

`init` detects the framework and package manager. Use route templates for supported layouts. Otherwise explain how to mount the handler. Allow `--no-install`. Do not deploy storage or publish the catalog.

Generate plan declarations in `plans.ts`. Import `plans` from `./plans` in the generated `billing.ts`.

Offer only missing dependencies for the selected integration. Use the package peer requirements. Check production, development, peer and optional declarations by name. Do not check or change declared versions.

`status` reports the environment and configuration without secrets. Never initialize storage or change Stripe resources. Report inconclusive checks as unavailable, not failed.

- **Host-managed Jazz:** Run `jazz-tools generate --check` locally. Use `--schema-dir` to select the schema directory. A nonzero exit means failure. If the tool cannot start, report unavailable.
- **Live storage:** Local files do not prove Jazz connectivity, migration status, or catalog sync. Leave remote migration checks to Jazz. Do not query Jazz administration endpoints.
- **Stripe:** List webhook endpoints only if account and mode match. An enabled endpoint with the pinned API version does not prove the destination.

For automation, `check` and `check schema` must fail if a required check fails or cannot run.

## Configuration and files

Load environment files from the selected project working directory before importing configuration.

Read `.env`, then `.env.local`. Resolve values with this precedence: inherited environment > `.env.local` > `.env`.

Resolve `--config` relative to `--cwd`. Otherwise discover `billing.ts` or separate `billingOptions.ts` in conventional project directories. Prefer the server when both files are together. Report ambiguous locations before import. Select named `billingOptions`, named `billing`, then default. Read [[runtime#Integration configuration and lifecycle#Application configuration|billing options]] without starting the server or executing the Effect. Never fall back after a load or validation failure.

Validate raw options. Reuse the configuration validated by a Synza instance without repeating provider price checks.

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

`listen` and `replay` require a complete local webhook URL, `NODE_ENV=development` or `NODE_ENV=test`, and a test `STRIPE_SECRET_KEY`. Neither command opens billing storage.

For `listen`, install Stripe CLI with `--events-from @self` support. Configure the local handler with the signing secret from `stripe listen --print-secret` for the same test key and device. Use `STRIPE_API_KEY` for that Stripe CLI setup command. Do not use a deployed endpoint secret.

Start the host separately. Run `synza listen --forward-to http://127.0.0.1:3000/synza/webhook` with the host's actual route. Interrupting Synza stops its Stripe CLI process. It does not stop the host. An interrupted delivery can have an unknown outcome.

`replay` runs independently. Use the local handler's `STRIPE_WEBHOOK_SECRET`. Confirm before retrieval.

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

Authorize storage deployment before initialization. Catalog approval does not authorize storage changes.

`push` uses the prepared Jazz bundle. It does not create host migrations. For Memory, use [[runtime#Integration configuration and lifecycle#Catalog publication configuration|programmatic publication]].

Before running `push`, disclose that Jazz can publish the schema, permissions, and migrations. A failed run can leave storage changes in place. Retry interrupted initialization with the same bundle.

[[publishCatalog#Before push|Catalog preview]] makes no catalog or Stripe writes. Cancelling publication does not undo storage preparation.

## Non-interactive approval

`--yes` supplies non-interactive approval for the selected command and mode.

| Command          | Approval covers                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `init --yes`     | Selected dependency installation and scaffold writes, including explicitly approved replacements. |
| `push --yes`     | Storage preparation and catalog publication. |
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
| Run `push --preview --yes` | Reject the unsupported flag before loading configuration or preparing storage. |
| Decline catalog publication after authorized storage initialization             | Publish no catalog changes. Do not undo the authorized storage initialization.                                                                                                                              |
| Start `listen` with an invalid destination or unverified test account | Do not start Stripe CLI. |
| Stripe CLI cannot start or exits with an error | Report failure without credentials or raw process output. |
| Interrupt `listen` | Stop the child process. Leave the application and Stripe registrations unchanged. |
