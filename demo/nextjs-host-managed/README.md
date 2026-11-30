# Next.js backend

Better Auth and Jazz only. No UI or Synza integration.

## Contents

- [Run](#run)
- [Generate](#generate)

## Run

From the repository root:

```sh
pnpm install
cd demo/nextjs-host-managed
cp .env.example .env.local
openssl rand -hex 32
```

Set `BETTER_AUTH_SECRET` in `.env.local` to the generated value, then run `pnpm dev`.

Routes: `/api/auth/*` and `/jazz/*`. SQLite defaults to `.jazz`. Do not open that directory from another process.

## Generate

From the demo directory, regenerate auth tables after changing auth declarations:

```sh
pnpm schema:auth
```

Follow [Jazz migrations](https://jazz.tools/docs/schemas/migrations) for schema changes, then run:

```sh
pnpm schema:generate
```

Restart the backend after changing schema or auth configuration.
