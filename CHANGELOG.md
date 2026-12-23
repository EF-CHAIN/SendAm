# Changelog

All notable changes to SendAm are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- API fee bumps take their per-operation fee from the 75th percentile of fees charged in Horizon `/fee_stats`, cached for 15 seconds, held under `STELLAR_FEE_BUMP_MAX_FEE_STROOPS`, and falling back to `STELLAR_BASE_FEE_STROOPS` when Horizon cannot be asked (#1104).
- Smart wallet contract: per-signer spend caps over a rolling 24-hour window (`add_capped_signer`, `set_spend_cap`, `transfer`), tracked in persistent storage, and an emergency `freeze()` by a guardian or an uncapped signer that stops all outgoing calls until an uncapped signer unfreezes (#1095).
- Oracle contract: up to five publishers per asset pair post their own quotes with `submit_quote`, and `get_median_rate` returns their median after leaving out quotes older than `max_age_secs` (by the ledger clock) and quotes further than `max_deviation_bps` from the rest; it gives no price when too few are fresh or they disagree (#1094).
- Contracts: `sendam-contract-common` has a two-step admin handoff, `propose_admin` then `accept_admin`, with `cancel_admin_transfer`, `get_pending_admin` and typed events, so a mistyped address can no longer lock a contract's upgrades. `set_admin` now clears an open offer (#1093).
- API channel account pool reclaims a lease held past `leaseTtlMs` (default 120 s) and locks its lost holder out, reports queue wait times in `getStats()`, and warns on pool starvation (`channel_pool_starved`) and on a channel running low on XLM (`channel_low_balance`) (#1105).
- Smart wallet contracts: the wallet and the factory now extend their instance TTL on every write, and the factory extends the persistent record of each deployed wallet, with tests asserting the TTLs after signer updates, executions and deployments (#1092).
- Attestation contract: `revoke_attestation(signer, subject, reason_code)` records a structured revocation reason readable through `get_revocation`, and `batch_attest` writes up to 20 attestations in one transaction, with typed `RevocationReasonRecorded` and `BatchAttested` events (#1096).
- API `wallet/muxedAccounts.js` classifies and validates multiplexed addresses: `M...` muxed accounts and the Protocol 30 `W...` muxed contract addresses (CAP-0084), with a type tag, the underlying `G...` or `C...` address and the 64-bit id (#1099).
- API anchor registry reports a fetched `stellar.toml` that does not match its pinned SHA-256 (`stellar_toml_pin_mismatch`) or whose `SIGNING_KEY` changed since the last probe (`stellar_toml_signing_key_drift`), and the anchor snapshot shows the key it saw and when it drifted (#1103).
- API startup refuses a deployment whose `STELLAR_NETWORK_PASSPHRASE`, `HORIZON_URL` or Soroban RPC endpoints (`SOROBAN_RPC_URL`, `SOROBAN_RPC_URLS`) belong to a different network than `STELLAR_NETWORK`, and lists every mismatch in one error (#1101).
- Contracts: the workspace is on `soroban-sdk` 30.0.0 (Protocol 30). The deprecated `events().publish`, `deploy_v2` and `update_current_contract_wasm` calls are replaced, with the published event topics and data unchanged, and a new `soroban-contracts` CI job builds every contract with `stellar-cli` v30, fails any `.wasm` over 128 KB, runs `cargo test --workspace` and `cargo clippy -- -D warnings` (#1097).
- API worker purges completed and failed BullMQ job history older than `QUEUE_HISTORY_RETENTION_DAYS` (default 7) daily via `queue.clean()` in bounded batches, keeping Redis memory bounded (#1017).
- API logger and HTTP access log redact Stellar secret keys, PINs and phone numbers through the shared `middlewares/redactPii` module (#1020).
- API exports Prometheus metrics `stellar_tx_submission_duration_seconds`, `stellar_tx_result_total{result}`, `stellar_tx_failure_codes_total{code}`, `stellar_fee_charged_stroops_total` and `stellar_base_fee_stroops`, with a `SendAmStellarSubmissionFailureRateHigh` alert at more than 2% failures over 5 minutes (#1019).
- Opt-in OpenTelemetry tracing (`OTEL_EXPORTER_OTLP_ENDPOINT`) across Express, HTTP, Prisma, pg, BullMQ and Horizon submission, with `traceparent` propagated from the WhatsApp webhook through the queue to the Stellar transaction (#1018).
- `@sendam/shared` logger keeps the last 100 entries in an in-memory ring buffer, with `logger.getRecentLogs()`, `logger.downloadLogs()` and `logger.clearLogs()` for support tickets (#811).
- `@sendam/shared` `StellarAddress` component renders `GABC...WXYZ` with a full-address tooltip and one-click copy (#808).
- `@sendam/shared` `formatRelativeTime` ("Just now", "5m ago", "2h ago", absolute after 24 hours) with live `subscribeRelativeTime` ticks and a `useRelativeTime` hook (#805).
- `@sendam/shared` `normalizeError` now returns `{ title, message, code }` and understands HTTP statuses, network failures, timeouts and Stellar Horizon result codes (#810).
- `docs/SECRET-SCANNING.md` has a "Run It Locally" section with the exact gitleaks install, self-test and scan commands (#466).
- Landing `Navbar`: below the `md` breakpoint a hamburger button (`aria-expanded`, `aria-controls`, `aria-label`) opens an accessible slide-out drawer with a backdrop, the section and onboarding links and the WhatsApp CTA. The drawer traps focus, closes on Escape, backdrop click or link click (smooth-scrolling to the section), locks page scroll while open and returns focus to the toggle (#493).
- Automated accessibility coverage for the admin dashboard: jest-axe scans
  plus keyboard/focus/landmark/label assertions over the real admin workflows
  (navigation, tables, pagination, forms, status indicators) in
  `apps/admin/src/accessibility.test.jsx`; runs in CI via
  `npm run test --workspace=apps/admin`.
- Secret scanning with gitleaks: CI workflow (`.github/workflows/secret-scan.yml`),
  custom ruleset (`.gitleaks.toml`) covering Stellar keys, provider tokens,
  database URLs, and generic high-entropy secrets. Self-test validates the
  scanner catches seeded fakes on every run. Local script
  (`scripts/secret-scan-self-test.sh`) for pre-push verification. See
  `docs/SECRET-SCANNING.md` for false-positive review and credential-rotation
  response.
- Code of Conduct (Contributor Covenant 2.1).
- Payment submission retry on Stellar `tx_bad_seq` to handle concurrent sends
  from the same account.
- Unit tests for transfer guardrails, recipient resolution, and request
  validators.
- USDC trustline support: `stellar.adapter.js` now exposes `getBalances()`,
  `resolveAsset('USDC')`, and `establishTrustline()`. `wallet.service.js`
  automatically opens the USDC trustline at wallet creation and on every
  `fundWallet` retry. Tests: `balance.multiasset.test.js`,
  `wallet.trustline.test.js`.
- SEP-10 REST authentication: challenge/token service in
  `services/restAuth.service.js` lets REST clients prove Stellar account
  ownership before accessing wallet, PIN, and KYC routes.
- Integration test suite: `webhook.integration.test.js`,
  `restAuthRoutes.integration.test.js`, `restProtectedRoutes.integration.test.js`,
  `deposits.jobs.test.js`, `seed.idempotency.test.js` — webhook flow, auth
  routes, protected routes, deposit polling, and idempotency under duplicate
  delivery are now tested end-to-end (mocked Horizon / WhatsApp boundaries).
- `apps/chat-sim` — WhatsApp chat simulator for local end-to-end development
  without requiring a live Meta webhook.
- Observability: Prometheus metrics, correlated JSON logs, and external
  exception delivery (see `docs/OBSERVABILITY.md`).
- Background worker split: `npm run start:worker` runs BullMQ processors and
  pollers separately from the HTTP API process (see `docs/BACKGROUND-WORKERS.md`).
- `ISSUE_CLOSURE_CHECKLIST.md` — reusable closure/release checklist requiring
  acceptance-criteria evidence for PRs and releases.
- Redis availability and recovery safeguards: a single shared connection policy
  in `apps/api/src/config/redis.js` (TLS from `rediss://` / `REDIS_CA` /
  `REDIS_TLS`, exponential bounded reconnect backoff, connect/command timeouts,
  keep-alive, and Sentinel topology for automatic failover). All Redis consumers
  (BullMQ queues, the WhatsApp DLQ, and per-sender ordering) now share one
  connection so an outage surfaces as consistent metrics/alerts instead of
  silently dropping accepted work. Disconnect, reconnect, failover, and recovery
  transitions emit Prometheus metrics and operator logs, and an inline fallback
  path is explicitly alarmed rather than silent. Tests:
  `apps/api/test/redis.safeguards.test.js`.

### Changed

- Documentation audit: `README.md` status, backend module tree, API summary, Node requirement (20.19+) and production-readiness lists now match the code (admin RBAC, per-administrator accounts and the `web`/`worker` process split are built, not open gaps); `docs/CHAT-SIM.md` is marked implemented and documents the interim in-memory conversation store; `ROADMAP.md` marks per-admin accounts built; broken links in the incident drill files, the `ISSUES.md` links, and two non-existent npm scripts in `docs/OPERATOR-RECOVERY-PLAYBOOK.md` were fixed; `CODE_OF_CONDUCT.md` no longer points at the previous repository owner.
- Admin dashboard accessibility fixes: `main` landmarks on the layout and
  login page, label/control associations on the login form, heading structure
  (stat values and welcome heading no longer skip levels), and live-region
  semantics for loading (`role="status"`) and error (`role="alert"`) states.
- HTTP request logging now uses the `combined` Morgan format in production
  (`dev` elsewhere) for production-grade access logs.
- The REST `POST /api/wallet/create` endpoint now marks the wallet as funded on
  successful Friendbot funding, matching the WhatsApp flow.
- Documentation audited for correctness against `main`:
  - All "Mongo-backed rate limiting" references corrected to "PostgreSQL-backed".
  - "Unit-only test suite" claim corrected; integration tests now documented.
  - "XLM only / no anchor-asset support" claim corrected; USDC is built.
  - Repository comparison links corrected to `EF-CHAIN/SendAm`.
  - Monorepo structure updated to include `apps/chat-sim`.
  - ROADMAP status vocabulary extended with `Configured` and `Approved` stages.

### Removed

- Draft issue backlogs that duplicated the GitHub issue tracker: `ISSUES.md`, `ISSUES_291_340.md`, `apps/api/docs/ISSUES_323_320_319_317.md`, `docs/GITHUB_READY_ISSUES.md` and `docs/FRONTEND_120_ISSUES.md`.
- `walkthrough.md`, a stray pull-request description for #197.

## [1.0.0]

### Added

- WhatsApp-first wallet experience: `create wallet`, `fund`, `balance`,
  `save <alias> <key>`, `contacts`, `send <amount> xlm <recipient>`, and
  `yes`/`no` confirmation flow.
- Stellar Testnet wallet creation with Friendbot funding (retry with backoff and
  a `fund` recovery command).
- Native XLM balance checks and payments through Horizon, with Stellar Expert
  receipt links stored for auditability.
- Saved recipient aliases for repeat payments.
- Confirmation-based transfers with an upfront balance check and a 10-minute
  pending-transfer expiry.
- Admin dashboard (Vite + React) for users, wallets, and transactions, with
  server-side pagination.
- REST API for wallet creation, balance, and transfers (unauthenticated;
  disabled in production by default via `ENABLE_WALLET_REST_API`).

### Security

- Authenticated AES-256-GCM encryption of wallet secrets; no fallback key
  (fails fast at startup if `ENCRYPTION_KEY` is missing or invalid).
- Admin authentication via HMAC-signed, expiring session tokens; the API refuses
  to start without `ADMIN_PASSWORD` and `JWT_SECRET`.
- WhatsApp webhook signature verification against `X-Hub-Signature-256`
  (fail-closed in production).
- Inbound message idempotency to prevent duplicate transfers from webhook
  retries.
- Per-user transfer guardrails: per-transaction cap plus rolling 24h amount and
  count limits.
- CORS allowlist enforced in production and PostgreSQL-backed rate limiting
  shared across instances (per-IP REST, per-sender WhatsApp).

### Operations

- `GET /health` readiness probe (503 when the database link is down).
- Graceful shutdown that drains in-flight requests before exit.
- Continuous integration: backend tests plus frontend lint and build on every
  pull request.

[Unreleased]: https://github.com/EF-CHAIN/SendAm/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/EF-CHAIN/SendAm/releases/tag/v1.0.0
