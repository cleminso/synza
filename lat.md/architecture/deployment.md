# Deployment

Synza runs billing operations in the host application's backend. Jazz stores billing data. The database can run in the same process or elsewhere.

## Table of contents

Choose where to run billing and where to keep the data.

- [Understand Jazz](#understand-jazz)
- [Jazz deployment options](#jazz-deployment-options)
- [Synza deployment](#synza-deployment)
  - [Supported targets](#supported-targets)
  - [Incoming integrations](#incoming-integrations)
- [Backup responsibility](#backup-responsibility)

## Understand Jazz

The Jazz backend runs transaction logic with the application. The Jazz core stores and synchronizes data and accepts or rejects transactions.

```text
Billing request or Stripe webhook
  → Application backend: Synza and Jazz backend
  → Jazz core: billing data and transaction acceptance
```

Choosing a store determines where core runs. It does not deploy the application or keep a billing operation running after an HTTP response.

## Jazz deployment options

These are native Jazz options, not public Synza factories.

| Jazz store                                                                                               | Application backend                             | Jazz core                                |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ---------------------------------------- |
| `sqlite()`                                                                                               | Native server                                   | Same process, SQLite on persistent disk  |
| `memory()`                                                                                               | Native server                                   | Same process, temporary memory           |
| `remote()`                                                                                               | Backend with network access to the core         | Existing core on a separate server       |
| [`vercel()`](https://jazz.tools/docs/setup/deployment/vercel)                                            | Vercel Functions                                | Sandbox with a persistent Drive          |
| [`durableObjects()`](https://jazz.tools/docs/setup/deployment/cloudflare-durable-objects) (experimental) | Cloudflare Worker with a backend Durable Object | Separate SQLite-backed Durable Object    |
| [`rivet()`](https://jazz.tools/docs/setup/deployment/rivet) (experimental)                               | TypeScript backend                              | Rivet actor with its own SQLite database |

## Synza deployment

The selected execution target is a long-running backend. The host can supply a Jazz instance or let Synza create it. See [[storage#Storage modes]] for ownership and [[runtime#Integration configuration and lifecycle#Store examples|storage configuration]].

### Supported targets

Run the application on a server, VM, or container with a supported runtime. Use SQLite or Remote for persistent billing. Use Memory only for tests and disposable environments.

```text
SQLite:  [Application + Synza + Jazz core] → persistent disk
Remote:  [Application + Synza] → [separate Jazz core]
```

For SQLite in a container, mount a persistent volume. Follow [[storage#Store options]] and [[storage#Database sharing and connections]] for store access and sharing.

The host awaits [[webhookProcessing|webhook processing]] before responding. It monitors failures and handles interruptions that require redelivery or operator action.

To detect startup failures before serving requests, await `billing.ready()`. Otherwise, the first billing call starts Synza. See [[runtime#Runtime lifetime]] for startup and shutdown.

A frontend on Vercel can use a long-running backend elsewhere. This does not require a Vercel adapter.

### Incoming integrations

These options are not supported Synza deployments. Each needs separate verification.

| Option                     | Status    | What to verify                                                                                                                                                                                        |
| -------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vercel Functions           | Proposed  | Publication and billing reach the same persistent core in each environment. Functions can authenticate, reconnect, and finish webhook processing before responding. Local SQLite does not prove this. |
| Cloudflare Durable Objects | Candidate | The billing instance follows the backend object's lifecycle when Jazz closes an idle instance and opens another.                                                                                      |
| Rivet                      | Candidate | The TypeScript backend can reconnect to the core actor after sleep or restart. The actor hosts the database, not billing operations.                                                                  |

Interruption, redelivery, and overlapping deployments must not duplicate billing effects. See [[webhookProcessing#Failure and continuation]] and [[stripe#Remote execution and local acceptance]].

Separate workers, queue-triggered Functions, durable workflows, scheduled execution, and actor platforms are outside the supported backend model.

## Backup responsibility

In both modes, the host arranges backups and verifies restores under [[storage#Backup and restore]]. For Remote Core, coordinate with the core operator.
