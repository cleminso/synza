# Deployment

Database hosting and billing execution are separate. Synza ships with the host application; the integration need not run in one process.

## Table of contents

Read the execution boundary before the selected backend and links to other proposals.

- [Execution and activation](#execution-and-activation)
- [Selected long-running backend](#selected-long-running-backend)
- [Backup responsibility](#backup-responsibility)
- [Execution proposals](#execution-proposals)

## Execution and activation

Execution identifies where Synza code runs. Activation identifies what starts or resumes unfinished processing after a request or process ends.

Persistent Jazz data does not keep a processor running or invoke it after failure. Synza owns billing recovery logic; the deployment supplies process supervision or another supported activation mechanism. [[stripeExecution#Processing and recovery decisions|Stripe execution]] owns durable work and recovery rules.

[[storage#Database sharing and connections|Storage]] owns authority connections. [[setup#Integration configuration and lifecycle#Synza lifecycle|Setup]] owns strict startup and traffic admission. Store and management choices do not imply support for every execution combination.

## Selected long-running backend

The first execution target is a long-running application backend. Synza handlers and the internal processor run within that backend's lifecycle.

With embedded Jazz SQLite, that backend has this topology:

```text
Your backend process
├── Host application + Synza API and processor
└── Embedded Jazz Core
          ↓
     SQLite on persistent storage
```

Deploy this backend on a server, VM, or container with a supported runtime and durable storage. Containers require a persistent volume, not an ephemeral writable layer. Only one process may open each SQLite directory under [[storage#Store options|SQLite's storage requirements]].

The store can contain billing tables alone or application and billing tables together under [[storage#Database sharing and connections|database sharing rules]]. This topology does not establish tested support for every deployment environment.

The host supplies a supported runtime, awaits creation before billing traffic, and runs the application process. Synza manages its processor and discovery recovery internally under [[setup#Integration configuration and lifecycle#Synza lifecycle|setup]]. SQLite needs durable disk; Remote Core needs supported authenticated connections. Memory is disposable, not production recovery storage.

Startup discovery and ongoing discovery must recover accepted work even when a crash prevented an in-memory wakeup. An HTTP server being alive does not establish processor progress. The host must monitor processing failures and blocked work.

Synza manages discovery recovery and admission under [[stripeExecution#Processing and recovery decisions]]. No host-managed worker is required. Synza cannot execute while the application process is stopped or suspended.

A frontend on Vercel can use an existing backend elsewhere for Synza. A separate application worker is a possible topology, not an additional verified execution target. Cross-process startup, credentials, and authority access need verification.

## Backup responsibility

Instance management does not establish backup support. [[storage#Backup and restore|Storage]] owns backup and copy constraints.

The host owns backup arrangements and restore validation in both management modes. For managed SQLite, follow Jazz's consistent backup procedure for the complete store. For Remote Core, arrange storage backups with the core operator. Synza manages the connection, not the operator's storage. Memory has no durable backup guarantee.

Do not assume automatic backups. Check [Jazz's backup support](https://jazz.tools/docs/operating/backups-and-upgrades) for the selected store.

## Execution proposals

Other execution targets require their own integration and verification. They do not change the selected long-running backend contract.

[[vercelAdapter|Vercel adapter]] records the proposed Function/Daemon integration, platform constraints, and verification gaps. It is proposed, not deferred or verified support.

Queue-triggered Functions, durable workflows, scheduled execution, and actor-platform adapters are not selected execution targets. [[stripeExecution#Processing and recovery decisions|Stripe execution]] owns the selected Jazz-backed inbox, discovery, and billing recovery rules independently of platform proposals.
