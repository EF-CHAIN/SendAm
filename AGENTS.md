# AGENTS.md — Contributor & AI-Agent Workspace Guide

Concise architectural map, verified workspace commands, and non-negotiable engineering invariants for `EF-CHAIN/SendAm`.

---

## 1. Monorepo & Workspace Layout

`SendAm` combines an npm workspaces JavaScript/TypeScript monorepo with a 7-crate Rust/Soroban Cargo workspace:

```text
SendAm/
├── apps/
│   ├── api/                 # Express backend, Prisma 7 ORM, BullMQ workers, Stellar direct-custody adapter (Node >= 20.19)
│   ├── admin/               # Vite + React operator dashboard (RBAC, KYC review, DLQ, ledger reconciliation)
│   ├── landing/             # Vite + React public marketing & onboarding readiness site
│   └── chat-sim/            # Dev-only Expo / React Native WhatsApp conversational simulator (Node >= 22.13)
├── packages/
│   └── shared/              # @sendam/shared — shared frontend API helpers, Stellar UI components, Vitest suite
├── contracts/               # Cargo workspace (Soroban SDK 29.0.1, Rust edition 2021)
│   ├── smart-wallet/        # Smart wallet policy & authorization contract
│   ├── escrow/              # Conditional payment escrow contract
│   ├── settlement/          # Cross-border corridor settlement contract
│   ├── attestation/         # Compliance & identity attestation contract
│   ├── escrow-harness/      # Contract integration test harness
│   ├── common/              # Shared Soroban types, errors, and storage keys
│   └── oracle/              # FX / price feed oracle contract
├── scripts/                 # Repo-level operational scripts (run-migrations.js, deploy-soroban.js, budget & a11y gates)
├── tests/                   # Cross-cutting integration (migrations, Stellar) & secret-scan suites
└── docs/                    # Operational runbooks (CHAT-SIM, BACKGROUND-WORKERS, OBSERVABILITY, COMMANDS)
```

---

## 2. Commands by Workspace (Cross-Checked Against `package.json` & `Cargo.toml`)

### Root (`package.json` — `sendam`)

| Task | Command |
|---|---|
| Install all npm workspaces | `npm install` (or `npm run install:all`) |
| Run API + Landing + Admin concurrently | `npm run dev` |
| Start individual apps | `npm run dev:api` · `npm run dev:worker` · `npm run dev:landing` · `npm run dev:admin` · `npm run dev:chat-sim` |
| Production frontend builds | `npm run build:landing` · `npm run build:admin` |
| Check frontend bundle budgets | `npm run check-budgets` |
| Lint (`api`, `landing`, `admin`) | `npm run lint` |
| Backend unit & integration tests (`node:test`) | `npm test` |
| Frontend & shared unit tests | `npm run test:admin` · `npm run test:landing` · `npm run test:shared` |
| Playwright E2E & visual suites | `npm run test:e2e:landing` · `npm run test:e2e:admin` · `npm run test:e2e:chat-sim` · `npm run test:visual` |
| Accessibility report | `npm run a11y:report` |
| Deploy Soroban contracts | `npm run deploy:contracts:testnet` · `npm run deploy:contracts:mainnet` |

### `apps/api` (`sendam-api`)

| Task | Command |
|---|---|
| Start API / BullMQ worker (prod) | `npm run start --workspace=apps/api` · `npm run start:worker --workspace=apps/api` |
| Start API / BullMQ worker (watch) | `npm run dev --workspace=apps/api` · `npm run dev:worker --workspace=apps/api` |
| Lint backend | `npm run lint --workspace=apps/api` |
| Run Node built-in test suite | `npm run test --workspace=apps/api` |
| Generate Prisma client | `npm run prisma:generate --workspace=apps/api` (needs `DATABASE_URL` set; no connection is made) |
| Create/apply local dev migration | `npm run prisma:migrate --workspace=apps/api` |
| Deploy migrations (advisory-locked) | `npm run prisma:deploy --workspace=apps/api` |
| Validate / provision production DB | `npm run db:validate --workspace=apps/api` · `npm run db:provision --workspace=apps/api` |
| Verify backup-restore drill | `npm run db:verify-restore --workspace=apps/api` |
| Validate OpenAPI specification | `node apps/api/scripts/validate-openapi.js` |
| Configure WhatsApp webhook | `npm run whatsapp:webhook:configure --workspace=apps/api` |

### `apps/admin` (`admin`) & `apps/landing` (`landing`)

| Task | `apps/admin` | `apps/landing` |
|---|---|---|
| Dev server | `npm run dev --workspace=apps/admin` | `npm run dev --workspace=apps/landing` |
| Build / Preview | `npm run build --workspace=apps/admin` · `preview` | `npm run build --workspace=apps/landing` · `preview` |
| Lint | `npm run lint --workspace=apps/admin` | `npm run lint --workspace=apps/landing` |
| Unit tests (Vitest) | `npm run test --workspace=apps/admin` | `npm run test --workspace=apps/landing` (`test:watch` available) |
| E2E tests (Playwright) | `npm run test:e2e --workspace=apps/admin` | `npm run test:e2e --workspace=apps/landing` |

### `apps/chat-sim` (`chat-sim`) & `packages/shared` (`@sendam/shared`)

- **`apps/chat-sim`**: `npm run start --workspace=apps/chat-sim` (`android`, `ios`, `web` targets), `npm test --workspace=apps/chat-sim` (Jest), `npm run test:e2e --workspace=apps/chat-sim` (Playwright). For Expo version specifics, read [`apps/chat-sim/AGENTS.md`](apps/chat-sim/AGENTS.md) first.
- **`packages/shared`**: `npm run test --workspace=packages/shared` (Vitest).

### `contracts/*` (Rust / Soroban Cargo Workspace)

```bash
stellar contract build    # Build every contract to target/wasm32v1-none/release/*.wasm (stellar-cli v30.0.0+)
cargo test --workspace    # Run after the build: smart-wallet's tests import its built WASM
```

Plain `cargo build` does not work for the contracts. The `soroban-sdk` 30.0.0 build script stops with "soroban-sdk requires stellar-cli v30.0.0+ to build a contract" for `wasm32v1-none`, and refuses `wasm32-unknown-unknown` on Rust 1.82+. `npm run deploy:contracts:testnet` only runs `cargo build` when `target/wasm32v1-none/release/sendam_smart_wallet.wasm` is missing, so build with `stellar contract build` first.

### What CI runs

| Workspace | Workflow → job | Commands |
|---|---|---|
| `apps/api` | `ci.yml` → `backend-lint` | `npm run lint --workspace=apps/api` |
| `apps/api` | `ci.yml` → `api-test-coverage` | fails a PR that changes `apps/api/src/**` without touching `apps/api/test/**` |
| `apps/api` | `test.yml` → `backend` | `npm run prisma:deploy --workspace=apps/api`, then `npm test` (Postgres 16 service) |
| `apps/api` | `test.yml` → `database-migrations` | `node --test tests/integration/migrations.test.js` and `npm run db:provision --workspace=apps/api` |
| `apps/admin` | `ci.yml` → `frontend-lint` | `npm run lint --workspace=apps/admin` |
| `apps/admin` | `test.yml` → `frontend-build` | `npm run test --workspace=apps/admin`, `npm run build:admin` |
| `apps/landing` | `ci.yml` → `frontend-lint` | `npm run lint --workspace=apps/landing` |
| `apps/landing` | `test.yml` → `frontend-build` | `npm run build:landing`, then `node scripts/check-frontend-budgets.js` for both apps |
| `apps/landing` | `test.yml` → `landing-tests` | `npm run test:landing` |
| `apps/admin`, `apps/landing` | `test.yml` → `accessibility-audit` | `npm run test:admin`, `npm run test:landing`, `npm run a11y:report -- --strict` |
| `apps/admin`, `apps/landing` | `visual-test.yml` → `visual-regression` | `npm run test:visual` |
| `apps/chat-sim` | `test.yml` → `chat-sim-tests` | `npm test --workspace=apps/chat-sim -- --ci` |
| `packages/shared` | none | run `npm run test:shared` yourself |
| `contracts/*` | `ci.yml` → `soroban-contracts` | `stellar contract build` (stellar-cli v30), a 128 KB limit on every `.wasm`, `cargo test --workspace`, `cargo clippy --workspace --all-targets -- -D warnings` |

---

## 3. Local Environment Setup

1. **Runtime Versions**: Node.js `>= 20.19` (`.nvmrc`; required by Prisma 7). `apps/chat-sim` requires Node.js `>= 22.13`.
2. **Database**: Run `docker compose up -d` for local PostgreSQL (`postgresql://sendam:sendam@localhost:5432/sendam` — omit `sslmode=require` locally).
3. **API Env (`apps/api/.env`)**: Copy `apps/api/.env.example` to `apps/api/.env`. The API fails fast at startup unless `DATABASE_URL`, `ENCRYPTION_KEY` (32-byte hex), `JWT_SECRET` (32+ chars), and `ADMIN_PASSWORD` (12+ chars) are set. For local simulator development without Meta credentials, set `ENABLE_CHAT_SIM=true` and `MESSAGE_TRANSPORT=sim`.
4. **Frontend Env**:
   - `apps/admin/.env`: `VITE_API_BASE_URL=http://localhost:3002/api` (optional `VITE_WS_URL`).
   - `apps/landing/.env`: `VITE_ADMIN_URL=http://localhost:3001` (optional `VITE_WHATSAPP_NUMBER`).
   - Remember Vite inlines `VITE_*` variables at build time — never prefix any secret with `VITE_`.

---

## 4. Architecture & Security Invariants

- **Stellar SDK Isolation**: Application services and controllers must **never** import `@stellar/stellar-sdk` directly. Route all Stellar/Horizon interactions through `apps/api/src/wallet/stellar.adapter.js` and `WalletService`.
- **Zero Secrets in Git**: Never commit `.env` files, real Stellar secret keys (`S...`), encryption keys, JWT secrets, or webhook tokens. `.gitleaks.toml` and `scripts/secret-scan-self-test.sh` enforce secret scanning in CI.
- **Never Skip or Edit Applied Migrations**: Schema changes must ship as forward-only Prisma migrations under `apps/api/prisma/migrations/` and deploy through `scripts/run-migrations.js` (which acquires PostgreSQL advisory lock `1022001`). Use `MIGRATION_DATABASE_URL` when `DATABASE_URL` points to a transaction pooler.
- **Fail-Closed Financial & Auth Surfaces**:
  - Unauthenticated wallet/compliance endpoints (`/api/wallet/*`, `POST /api/compliance/pin`, `POST /api/compliance/kyc/start`) remain gated behind `ENABLE_WALLET_REST_API` (disabled by default in production).
  - Admin endpoints in `apps/api/src/routes/admin.routes.js` must enforce `requireAdmin(<permission>)`.
  - Production WhatsApp webhooks must verify `X-Hub-Signature-256` and preserve inbound idempotency.
- **CI Test Coverage Gate**: Any PR modifying `apps/api/src/**` **must** include corresponding test updates under `apps/api/test/**` (enforced by the `api-test-coverage` job in `.github/workflows/ci.yml`).

## 5. Rules for Every Change

- **Every PR ships tests.** `CONTRIBUTING.md` says PRs without tests for new or changed code are closed unreviewed.
- **Testnet only.** The API and `scripts/deploy-soroban.js` refuse the public network unless `STELLAR_ALLOW_MAINNET=true` (or `--allow-mainnet`). Develop and test on testnet. Never use real funds.
- **Never commit `.env` files or keys.** See Zero Secrets in Git above.
- **Mock data only in dev, behind `VITE_USE_MSW=true`.** `apps/admin` and `apps/landing` start the MSW worker only when `import.meta.env.DEV` is true and `VITE_USE_MSW` is `'true'`. Production builds never serve mock data.
- **`apps/api/src` changes need a test change.** See the CI Test Coverage Gate above.
- **Frontend bundle budgets.** After `npm run build:landing` and `npm run build:admin`, `npm run check-budgets` must pass. The limits are in `scripts/bundle-budgets.config.json`.
- **This file is tested.** `apps/api/test/agentsDoc.test.js` fails when an `npm run` script named here is missing from the matching `package.json`. Update this file when you rename a script.
