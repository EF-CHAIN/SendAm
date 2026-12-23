# Quickstart — local dev in one command

Get the SendAm backend running locally without WhatsApp.

## Prerequisites

- Node.js from [`.nvmrc`](../.nvmrc) (Prisma 7 needs 20.19+, 22.12+ or 24+) and npm
- Docker with the Compose plugin (`docker compose version`)

## 1. Install and set up

```bash
git clone <repo-url> && cd SendAm
npm install
npm run setup:local
```

`npm run setup:local` ([`scripts/setup-local.js`](../scripts/setup-local.js)):

1. Creates `apps/api/.env`, `apps/admin/.env` and `apps/landing/.env` from their
   `.env.example` files **only when they do not exist**. An existing `.env` is
   never changed. The API file gets:
   - a fresh `ENCRYPTION_KEY`, `JWT_SECRET` and a random `ADMIN_PASSWORD`. The
     password is printed once, together with the `admin@example.com` login;
   - `DATABASE_URL` and `REDIS_URL` pointing at the local containers;
   - an empty `ENABLE_CHAT_SIM`, which means on outside production, as the tests
     expect.
2. Starts Postgres 16 and Redis 7 from [`docker-compose.yml`](../docker-compose.yml)
   and waits until both are healthy.
3. Runs `prisma:generate` and `prisma:deploy`, then seeds demo data
   (`npm run db:seed --workspace=apps/api`). The seeded users and wallets are
   obviously fake (`GDEMO…` keys) and testnet only.

Running it again is safe: it keeps your `.env` files and re-applies migrations
and the idempotent seed. It refuses to migrate or seed a database that is not
local, or a `STELLAR_NETWORK` other than `testnet`, unless you pass
`--allow-remote`. Other flags: `--skip-docker` (the services are already
running) and `--skip-seed`.

## 2. Run

```bash
npm run dev:api        # API on http://localhost:3002
```

Health checks (from a second terminal):

```bash
curl http://localhost:3002/health/live   # liveness
curl http://localhost:3002/health        # readiness: database and Redis, 200 when both answer
```

Stop the containers with `docker compose down` (add `-v` to also drop the
database volume).

## 3. Explore without WhatsApp

- The chat simulator's interface is described in [`CHAT-SIM.md`](CHAT-SIM.md).
- The REST wallet API ships off (`ENABLE_WALLET_REST_API=false`). Enabling it
  also needs `STELLAR_AUTH_SIGNING_KEY`, and every request needs a SEP-10
  session; see [`STELLAR.md`](STELLAR.md).

## 4. Tests

```bash
npm test               # API test suite, from the repo root (node:test, no extra deps)
```

The tests read `apps/api/.env`, so keep `ENABLE_CHAT_SIM` empty. Landing page
tests: `npm run test:landing`.

Every PR must ship tests — see CONTRIBUTING.md.

## 5. Frontends (optional)

`setup:local` already created `apps/admin/.env` and `apps/landing/.env`.

```bash
npm run dev:landing    # public site
npm run dev:admin      # admin dashboard
```

Log in to the admin dashboard as `admin@example.com` with the `ADMIN_PASSWORD`
that setup printed (it is also in `apps/api/.env`). The first login provisions
the administrator.

## Alternative: a cloud database instead of Docker

If you prefer a hosted Postgres, use a free [Neon](https://neon.tech) database
or a [Supabase](https://supabase.com) project. For Supabase, use its **Session
pooler** connection string (port 5432), since the direct connection is
IPv6-only on the free plan.

```bash
cp apps/api/.env.example apps/api/.env
```

Then set these in `apps/api/.env`. The server fails fast at startup without
them:

```env
DATABASE_URL=postgresql://...      # your Neon or Supabase connection string
ENCRYPTION_KEY=<64-char hex>       # openssl rand -hex 32
JWT_SECRET=<32+ chars>             # openssl rand -hex 32
ENABLE_CHAT_SIM=
```

URL-encode special characters in the password (`@` becomes `%40`). Then run:

```bash
npm run prisma:generate --workspace=apps/api
npm run prisma:deploy --workspace=apps/api
npm run db:seed --workspace=apps/api     # optional demo data
```

Without `REDIS_URL`, `/health` (readiness) returns 503 "degraded".
`/health/live` still answers 200. Redis and WhatsApp settings are only enforced
in production.

## Where to go next

- [`COMMANDS.md`](COMMANDS.md) — what the bot understands
- [`STELLAR.md`](STELLAR.md) — Stellar concepts this codebase leans on
- [`../ARCHITECTURE.md`](../ARCHITECTURE.md) — how the backend is put together
- [Open issues](https://github.com/EF-CHAIN/SendAm/issues) — the backlog; filter by the `good first issue` label
