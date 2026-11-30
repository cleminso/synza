# Vercel adapter proposal

Vercel integration is a proposal. Architecture owns deployment and billing recovery contracts.

## Table of contents

Read the proposed topology before its constraints and verification requirements.

- [Proposed Vercel support](#proposed-vercel-support)
- [Configuration proposal](#configuration-proposal)
- [Vercel verification](#vercel-verification)

## Proposed Vercel support

A Synza Vercel adapter would connect Function ingress and Daemon processing. Jazz's `vercel()` store separately hosts the database.

```text
Vercel Function: Synza billing HTTP handler
                         |
                         v
                persistent Jazz authority
                         ^
                         |
Vercel Daemon: Synza internal processor
```

The adapter would supply Function/worker entrypoint wiring, initialization, connection setup, shutdown handling, and deployment templates or generation. The host supplies billing configuration, provider credentials, Vercel project access, and deployment permissions.

Await `createSynza(...)` in server TypeScript; do not pass it to `vercel.json`. Vercel configuration declares how to build and run entrypoints and the Daemon.

Creation initializes configured Jazz resources; Jazz's Vercel store can provision its database resources. Synza creation does not register application deployment infrastructure or launch the Daemon. Cross-process startup conditions still need verification; startup success does not guarantee continued availability.

Both management modes must follow [[storage#Database sharing and connections|authority connection and schema-ownership contracts]]. Exact worker connection fields and the choice between a trusted backend client and a publishing backend remain unresolved.

Daemons restart processes, not interrupted billing operations. Their local disk is ephemeral. Deployment versions can overlap; even one configured instance does not establish exclusive processing. Forced termination can skip graceful cleanup. Follow [[stripeExecution#Processing and recovery decisions|billing recovery contracts]] for durable work, current ownership, and safe repeated remote operations.

Daemons currently support production, not previews, and use configured instance counts rather than automatic scaling. Preview processing and cross-process evidence of [[setup#Integration configuration and lifecycle#Synza lifecycle|strict startup]] remain unresolved. Do not gate Jazz connectivity on processor startup when the processor needs that connectivity to start.

This proposal reuses the existing internal inbox and discovery contract; it does not require an external queue service. [[deployment|Deployment]] owns the selected execution target and the boundary between persistence and activation.

## Configuration proposal

These examples describe proposed interfaces, not implemented exports. Managed Vercel storage is deferred; the platform design remains a proposal.

Synza-managed Jazz:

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

Host-managed Jazz:

```ts
import { createSynza } from "synza";
import { vercelAdapter } from "synza/vercel";

const billing = await createSynza({
  storage: jazz,
  platform: vercelAdapter(),
});
```

Both excerpts omit Plan and plugin configuration. The host-managed excerpt also omits its generated `app`. Use separate namespaces for each environment. These examples do not configure worker credentials or establish preview processing.

## Vercel verification

Local SDK checks confirm credential-file behavior only. They do not establish real authorization, Jazz deployment support, or billing crash recovery.

With synthetic tokens, the installed Vercel SDKs read a token file without request context, derive project/team identifiers, reread replaced tokens through both credential paths, and reject empty or missing files without environment fallback. No live credentials were used.

Vercel documents rotating Daemon token files. Use a compatible OIDC SDK and obtain a fresh token for each credential request; do not cache the token. Inspect resolved dependencies rather than assuming support from package names.

Before promoting Vercel support, verify:

- Jazz recognizes the actual Daemon environment and selects the intended persistent store, not local fallback storage.
- Function and Daemon reach the same authority with compatible schema, permissions, and environment selection.
- Sandbox/Drive management and core access are authorized; credentials refresh during continued operation and reconnect.
- Interrupted startup, forced termination, process restart, and deployment overlap preserve accepted work and prevent duplicate billing effects.
- Strict startup has a valid cross-process admission mechanism and no circular dependency.

These are verification requirements, not completed integration tests. Installed Jazz artifacts and the reference checkout can differ despite matching version labels; verify the dependency used by Synza.

Sources: [Jazz Vercel deployment](https://jazz.tools/docs/setup/deployment/vercel), [Jazz backend clients](https://jazz.tools/docs/setup/backend-client), [Vercel Daemons](https://vercel.com/docs/daemons), and [Vercel OIDC](https://vercel.com/docs/oidc/reference).
