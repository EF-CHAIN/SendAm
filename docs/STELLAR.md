# Stellar primer for SendAm contributors

You can contribute to most of SendAm knowing zero blockchain. This page is
the minimum Stellar knowledge for touching the wallet/payment path, mapped
to where each concept lives in the code.

## Accounts and keys

A Stellar account is a keypair:

- **Public key** — `G...`, 56 characters. This is the address you share.
- **Secret key** — `S...`. Signs transactions. In SendAm it is generated in
  `stellar.adapter.js`, encrypted with AES-256-GCM (`crypto.service.js`),
  and only ever decrypted inside `wallet.service.js` for the moment of
  signing. Plaintext secrets never leave that file — keep it that way.

An account **does not exist** on the network until it holds the minimum XLM
balance (see reserves). Sending to a `G...` address that was never funded
fails with "Destination account does not exist" — that's why
`stellar.adapter.js` checks `loadAccount(destination)` before paying.

## Reserves (why accounts need XLM)

Stellar requires every account to hold a **base reserve** (currently 0.5 XLM
per entry, 1 XLM minimum for the account itself). Each additional entry —
like a trustline — adds to the requirement. Practical consequences:

- A brand-new wallet can't do anything until someone deposits XLM into it.
- On **testnet**, [Friendbot](https://friendbot.stellar.org) funds any
  account with 10,000 test XLM — `fundTestnetAccount()` in the adapter
  wraps it with retries.
- On **mainnet** there is no Friendbot. New wallets need real XLM deposited
  before they can do anything — see the [ROADMAP](../ROADMAP.md) for the
  path to production.

WhatsApp's balance reply and the wallet balance API show spendable XLM alongside
the total. Spendable XLM uses the latest Horizon ledger reserve and the current
one-operation fee. It also accounts for sponsorships and open sell offers.
The signing adapter rechecks the amount before sending.

## Assets and trustlines

XLM is the native asset; everything else (USDC, NGN tokens) is an **issued
asset** identified by `code + issuer address`. Before an account can hold an
issued asset it must open a **trustline** to it (a `changeTrust` operation),
which costs one reserve entry.

Consequences you'll hit in code:

- `resolveAsset()` in `stellar.adapter.js` maps an asset code to the SDK
  object using the configured issuer for USDC, NGN, or GHS.
- Paying USDC to an account with no USDC trustline fails with `op_no_trust`.
  User-facing code must translate that to a human sentence.
- Same asset code from a different issuer is a **different asset**. Issuer
  addresses live in config, never hardcoded.

## Transactions, sequence numbers, fees

- Every transaction is built against the source account's **sequence
  number**. Two concurrent sends from one account race; the loser fails with
  `tx_bad_seq`. The adapter already retries that case — read the comment
  above `isBadSequence()` before touching submission logic.
- Fees are tiny (100 stroops base = 0.00001 XLM) but nonzero, paid in XLM by
  the source account. *Fee-bump transactions* let a different account pay
  the fee, if that's ever needed.
- Transactions can carry a **memo** (useful for payment references and exchange deposit routing).

## Memos and Muxed Accounts (SEP-23 & SEP-30)

Stellar payments can specify destination routing via Memos or Muxed Addresses:

- **Supported Memo Types**: `text` (max 28 bytes UTF-8), `id` (unsigned 64-bit integer string), `hash` (32-byte hex/buffer), `return` (32-byte hex/buffer).
- **Muxed Accounts (`M...`)**: SEP-23 Muxed addresses embed a 64-bit subaccount ID into a 69-character address (`M...`). SendAm resolves the underlying classic `G...` key for Horizon account verification while keeping the `M...` address for payment operation destination.
- **Conflicting Combination Rule**: Providing both a Muxed destination (`M...`) AND an explicit separate memo is **conflicting** and will be rejected prior to transaction construction.
- **Redaction**: Memos containing sensitive identifiers are masked (`ab***ef`) in user-facing receipts, logs, and audit records.

## Horizon (the API you actually call)

Nodes speak SCP; apps speak to **Horizon**, a REST API over the ledger.
SendAm's Horizon URL is `STELLAR_HORIZON_URL` in config
(testnet default: `https://horizon-testnet.stellar.org`).

Endpoints you'll meet in this codebase:

- `GET /accounts/{id}` — balances, sequence, trustlines (`loadAccount`)
- `POST /transactions` — submit a signed transaction
- `GET /accounts/{id}/payments?cursor=` — payment history; **cursor-paginated**,
  which is exactly how the deposit poller tracks "what's new" per wallet

Horizon error responses carry `extras.result_codes` — that's where
`op_no_trust`, `op_underfunded`, `tx_bad_seq` live.

## Cross-asset payments and loyalty fees

Use the authenticated `POST /api/wallet/send` endpoint with `asset` and
`amount` for the source asset and its maximum debit. Provide `destinationAsset`
and `destinationAmount` to set the recipient's asset and exact receive amount.
Horizon searches both directions, and SendAm signs a strict-receive operation
with at most 0.5% headroom above the best strict-receive quote, within the caller's
source cap and the wallet's spendable balance. Confirmed receipts show the
actual source debit and the destination amount.

For NGN/GHS, set `STELLAR_NGN_ISSUER` and `STELLAR_GHS_ISSUER` to the anchor
accounts trusted on the selected `STELLAR_NETWORK`. Both asset issuers and
spendable liquidity must be present on that network. Source and destination
wallets need the relevant trustlines. XLM and configured USDC can also be used
as path endpoints.

SendAm counts confirmed volume over the preceding 30 days in the source asset.

| Source asset | Silver volume | Gold volume |
| --- | ---: | ---: |
| XLM or USDC | 100 | 1,000 |
| NGN | 100,000 | 1,000,000 |
| GHS | 1,000 | 10,000 |

Silver discounts the fee by 10% and earns a voucher worth 5% of the final fee.
Gold discounts the fee by 25% and earns a voucher worth 10% of the final fee.
A later quote automatically uses the oldest available voucher in the same
asset that fits within the fee. The voucher is earned on ledger confirmation,
after any voucher used on that payment has been deducted from the fee.

WhatsApp uses the fee shown on the confirmation prompt. REST clients can use
`POST /api/pricing/quote` with a Bearer session and the same source asset in
`baseCurrency` and `quoteCurrency`, then pass the returned `id` as `quoteId`
when sending.

## Frontend display: precision, issuer labels, explorer links

Amounts reach the UI as decimal strings; the UI only picks how many digits to
show. Precision is decided in one place — `ASSET_RULES` in
`apps/api/src/utils/money.js` — and the admin API returns it per row:

| Asset | Precision | Why |
|---|---|---|
| XLM | 7 | 1 XLM = 10,000,000 stroops |
| USDC | 7 | on-chain amount, same 7-dp scale |
| USD, EUR, GBP, NGN | 2 | fiat display currencies |

`apps/admin/src/pages/Dashboard.jsx` renders each row with
`minimumFractionDigits: row.precision ?? 2`, so `12.5000000` XLM prints as
`12.5000000` while a USD row prints `12.50`. When the API cannot price an asset
it returns `precision: null` with `source: 'unsupported_asset'` and the `?? 2`
fallback applies — read that as "not validated", not as a real 2-dp rule. The
other `source` values are `identity`, `exchangerate-api`, and `unavailable`.

Fiat equivalents render as currency (`$12.50`), never as a 7-dp string. The
landing `CurrencyCalculator.jsx` deliberately shows 2 decimals: it is a
marketing estimate, not a ledger amount.

Decoded XDR in the admin goes through `stroopsToXlm()`
(`apps/admin/src/lib/xdrDecoder.js`): stroops ÷ 10,000,000 with
`maximumFractionDigits: 7`, so `1234567` → `0.1234567` and `10000000` → `1` —
unlike the balance table it drops trailing zeros.

Issuers are shown as text, not a graphical badge: `formatAsset()` renders
`USDC (GBBD47IF…)` for issued assets and `Native (XLM)` for XLM, which has no
issuer. Any UI that judges trust must call `assetIdentity.js` — same code from a
different issuer is a different, untrusted asset.

Explorer links are derived from the network, never hardcoded: `getTransactionUrl()`
in `stellar.adapter.js` returns `https://stellar.expert/explorer/testnet/tx/{hash}`
on testnet and `https://stellar.expert/explorer/public/tx/{hash}` on mainnet;
account pages use the same base plus `/account/{G...}`. Both bases are declared
as `explorerBaseUrl` in `apps/api/src/config/networkProfiles.js`.

SEP-38 (quote) and SEP-24 (interactive deposit/withdraw) are **not implemented**
here — only SEP-10 auth is. The `rate` behind the balance table comes from
`apps/api/src/pricing/` (off-chain FX), not from an anchor quote, so it is a
display convenience rather than an executable price.

## Funding-account health and operator runbook

SendAm now measures the live funding account's base fee, native XLM balance, and projected reserve pressure before wallet creation or payouts block. The monitor is implemented in `stellar.adapter.js` via `getFundingAccountHealth()` and reads thresholds from `config.stellar.thresholds`.

Recommended defaults:

- Base fee warning: 200 stroops, critical: 250 stroops
- Funding balance warning: 20 XLM, critical: 10 XLM
- Reserve usage warning: 70%, critical: 85%

A healthy funding account should have:

- `status === 'ok'`
- `reserveStatus` below warning threshold
- enough free XLM to cover at least one future reserve cycle for new customer wallets

If the monitor raises a warning or critical alert, use this runbook:

1. Top up the configured funding account before funding more wallets.
2. Check the current Horizon base fee; if it is near or above the critical threshold, slow batch payouts and fund the account immediately.
3. Review reserve stress: if projected reserve consumption exceeds the warning threshold, pause wallet creation and trustline setup until the balance recovers.
4. Confirm the operator alert is tied to a real account and not a temporary network spike before redeploying traffic.

This gives operators a single signal to act on instead of discovering failed wallet creation after the fact.

## Testnet vs mainnet

| | Testnet | Mainnet |
|---|---|---|
| Money | Fake | Real |
| Funding | Friendbot | Real XLM / sponsored reserves |
| Network passphrase | `Test SDF Network ; September 2015` | `Public Global Stellar Network ; September 2015` |
| Resets | Periodically wiped by SDF | Never |

The passphrase is part of every signature — sign with the wrong one and the
transaction is invalid. `config.stellar.network` drives the choice; never
hardcode it. **All development happens on testnet. PRs that touch mainnet
behavior get extra scrutiny.**

### Mainnet safety controls

The codebase enforces several safety controls when `STELLAR_NETWORK` is set
to `public` (or any value other than `testnet`):

1. **Friendbot blocked** — `fundTestnetAccount()` in `stellar.adapter.js`
   immediately throws if `config.stellar.isMainnet` is `true`. This prevents
   accidental testnet funding calls from reaching mainnet.

2. **USDC issuer validation** — `validateEnv()` rejects startup if the
   configured `STELLAR_USDC_ISSUER` is the Testnet issuer address while
   running on mainnet. This catches misconfigured `.env` files before any
   transactions can execute.

3. **Horizon URL** — defaults to `https://horizon-testnet.stellar.org` for
   testnet. Mainnet deployments must explicitly set `STELLAR_HORIZON_URL`
   to a public Horizon instance (e.g. `https://horizon.stellar.org`).

### Environment variables for mainnet

| Variable | Testnet default | Mainnet requirement |
|---|---|---|
| `STELLAR_NETWORK` | `testnet` | `public` |
| `STELLAR_HORIZON_URL` | `https://horizon-testnet.stellar.org` | Must be set to a public Horizon URL |
| `STELLAR_USDC_ISSUER` | Testnet issuer | Must be Circle's mainnet issuer: `GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN` |
| `STELLAR_NETWORK_PASSPHRASE` | unset (optional) | If set, must be `Public Global Stellar Network ; September 2015` |
| `SOROBAN_RPC_URL`, `SOROBAN_RPC_URLS` | `https://soroban-testnet.stellar.org` | Must be mainnet RPC endpoints, over HTTPS |

Startup checks these against each other and refuses to boot when they disagree: a
passphrase that is not the selected network's, a Horizon host of the other network, or a
Soroban RPC endpoint that is the other network's known host or names it in its hostname
(`testnet` or `futurenet` on mainnet; `mainnet`, `pubnet` or `futurenet` on testnet). Every
mismatch is listed in one error. Mainnet RPC is run by many providers, so a provider whose
hostname does not name a network cannot be checked this way.

### Rollback

If a mainnet deployment needs to be rolled back:

1. Set `STELLAR_NETWORK=testnet` to disable mainnet controls.
2. Revert to testnet Horizon URL and USDC issuer.
3. All pending mainnet transactions remain on-ledger; rollback only affects
   future operations.

### Operational notes

- **Idempotency**: `fundTestnetAccount` treats "account already exists" as
  success. `establishTrustline` is a no-op if the trustline already exists.
  Retries are safe for all financial operations.
- **Partial failures**: Payment submission retries only on `tx_bad_seq`
  (concurrent transaction conflict). All other failures are terminal and
  surfaced with human-readable messages.

## Protocol 30 Soroban contract deployment & upgrade rehearsal

SendAm's Soroban workspace (`Cargo.toml`, `soroban-sdk = "30.0.0"`, built with `stellar contract build` from `stellar-cli` v30.0.0 or newer) compiles to the `wasm32v1-none` target and deploys through `scripts/deploy-soroban.js` alongside `stellar-cli` (`stellar`). Always complete a full rehearsal on **Testnet** before running any **Mainnet** deploy or upgrade.

> **Key separation warning (Testnet vs Mainnet):**
> - Never reuse a Testnet deployer or contract admin key on Mainnet, and never import a Mainnet secret seed into a developer workstation's Testnet identity store.
> - Prefer `SOROBAN_DEPLOYER_SECRET_KEY` injected from a secret manager (or a hardware/named `stellar keys` identity) over passing `--secret-key` as a CLI argument, which exposes the key in shell history and process lists.
> - Never commit `.env` files or raw Stellar secret seeds (`S...`); CI enforces `.gitleaks.toml` across git history.

### 1. CLI flags and environment variables (`scripts/deploy-soroban.js`)

| Flag | Environment variable | Default / Notes |
|---|---|---|
| `--network <testnet\|mainnet\|public>` | `SOROBAN_NETWORK` / `STELLAR_NETWORK` | `testnet`. Mainnet (`mainnet` or `public`) is rejected unless `--allow-mainnet` or `STELLAR_ALLOW_MAINNET=true` is also set. |
| `--rpc-url <url>` | `SOROBAN_RPC_URL` | `https://soroban-testnet.stellar.org` (testnet) or `https://mainnet.sorobanrpc.com` (public), from `apps/api/src/config/soroban.js`. |
| `--wasm <path>` | `SOROBAN_WASM_PATH` | `target/wasm32v1-none/release/sendam_smart_wallet.wasm` |
| `--env <path>` | `SOROBAN_ENV_PATH` | `apps/api/.env` (updated in place with StrKey-validated contract IDs and WASM hash) |
| `--secret-key <key>` | `SOROBAN_DEPLOYER_SECRET_KEY` | Deployer signing key. Omit (or pass `--dry-run`) to derive deterministic offline IDs without submitting transactions. |
| `--allow-mainnet` | `STELLAR_ALLOW_MAINNET=true` | Required safety gate for Mainnet/Public deploys. |
| `--skip-build` | — | Skip `cargo build --target wasm32v1-none --release`. |
| `--skip-optimize` | — | Skip `soroban contract optimize` / `stellar contract optimize`. |
| `--dry-run` | — | Validate network profile and compute deterministic IDs/hashes without submitting on-chain transactions. |

`deployContractToNetwork()` also queries the remote RPC node's `getNetwork()` and aborts if its passphrase disagrees with the target network (`Test SDF Network ; September 2015` vs `Public Global Stellar Network ; September 2015`).

### 2. Build, optimize, and dry-run locally

```bash
# 1. Run contract tests and compile the release WASM binary
cargo test --workspace
cargo build --target wasm32v1-none --release

# 2. Optimize the compiled WASM (matches scripts/deploy-soroban.js)
stellar contract optimize \
  --wasm target/wasm32v1-none/release/sendam_smart_wallet.wasm \
  --wasm-out target/wasm32v1-none/release/sendam_smart_wallet.optimized.wasm

# 3. Rehearse the pipeline offline (writes deterministic values to a scratch env file)
node scripts/deploy-soroban.js \
  --network testnet \
  --skip-build \
  --dry-run \
  --env /tmp/sendam-testnet-dryrun.env
```

### 3. Deploy to Testnet (rehearsal) and Mainnet

**Testnet rehearsal** (using a dedicated funded Testnet key):

```bash
export SOROBAN_DEPLOYER_SECRET_KEY="<testnet-deployer-secret>"
npm run deploy:contracts:testnet
# Equivalent explicit invocation:
node scripts/deploy-soroban.js \
  --network testnet \
  --rpc-url https://soroban-testnet.stellar.org \
  --wasm target/wasm32v1-none/release/sendam_smart_wallet.wasm \
  --env apps/api/.env
```

**Mainnet deployment** (only after Testnet rehearsal, WASM verification, and change approval — using a separate Mainnet deployer key):

```bash
export SOROBAN_DEPLOYER_SECRET_KEY="<mainnet-deployer-secret>"
export STELLAR_ALLOW_MAINNET=true
node scripts/deploy-soroban.js \
  --network mainnet \
  --allow-mainnet \
  --rpc-url https://mainnet.sorobanrpc.com \
  --wasm target/wasm32v1-none/release/sendam_smart_wallet.wasm \
  --env /path/to/mainnet-deploy.env
```

On success, `scripts/deploy-soroban.js` prints JSON containing `contractId` and `wasmHash` and updates `STELLAR_NETWORK`, `SOROBAN_NETWORK`, `SOROBAN_NETWORK_PASSPHRASE`, `SOROBAN_RPC_URL`, `SOROBAN_SMART_WALLET_FACTORY_ID`, and `SOROBAN_SMART_WALLET_WASM_HASH` in the target `--env` file.

### 4. WASM hash verification

Verify that the bytecode live on-ledger matches the optimized local artifact bit-for-bit before enabling traffic:

```bash
# Local SHA-256 of the optimized artifact (must match SOROBAN_SMART_WALLET_WASM_HASH)
sha256sum target/wasm32v1-none/release/sendam_smart_wallet.optimized.wasm

# Fetch the deployed WASM from the ledger and compare hashes
stellar contract fetch \
  --id "<CONTRACT_ID>" \
  --network testnet \
  --out-file /tmp/deployed.wasm
sha256sum /tmp/deployed.wasm
```

Replace `--network testnet` with `--network mainnet` when verifying a Mainnet contract. Both SHA-256 digests and `SOROBAN_SMART_WALLET_WASM_HASH` must be identical.

### 5. TTL extension (state archival hygiene)

Soroban contract instances, WASM bytecode entries, and persistent storage entries expire if their TTL lapses. In addition to the in-contract `extend_ttl` calls in `contracts/escrow`, `contracts/settlement`, and `contracts/attestation`, operators should proactively extend both the contract instance and its uploaded WASM code entry during deployment and scheduled maintenance:

```bash
# Extend contract instance + code TTL (use --network mainnet for production)
stellar contract extend \
  --id "<CONTRACT_ID>" \
  --source-account "<OPERATOR_IDENTITY>" \
  --network testnet \
  --durability persistent \
  --ledgers-to-extend 535680

# Extend the uploaded WASM bytecode entry directly (especially before upgrades or rollbacks)
stellar contract extend \
  --wasm-hash "<WASM_HASH_HEX>" \
  --source-account "<OPERATOR_IDENTITY>" \
  --network testnet \
  --ledgers-to-extend 535680
```

### 6. Timelocked upgrade rehearsal (`UpgradeManager`) and rollback

Contracts using `contracts/common/src/upgrade.rs` (`UpgradeManager`) enforce a **48-hour timelock** (`TIMELOCK_DELAY_SECONDS = 172_800`) between proposing a new WASM hash and executing `update_current_contract_wasm`:

```bash
# 1. Upload the new optimized WASM and record the returned 64-hex WASM hash
stellar contract upload \
  --wasm target/wasm32v1-none/release/sendam_smart_wallet.optimized.wasm \
  --source-account "<ADMIN_IDENTITY>" \
  --network testnet

# 2. Propose the upgrade (starts the 48-hour timelock; emits `propose` event)
stellar contract invoke \
  --id "<CONTRACT_ID>" \
  --source-account "<ADMIN_IDENTITY>" \
  --network testnet \
  -- propose_upgrade \
  --admin "<ADMIN_G_ADDRESS>" \
  --new_wasm_hash "<NEW_WASM_HASH_HEX>"

# 3. Inspect the pending proposal (verify new_wasm_hash and unlock_at)
stellar contract invoke \
  --id "<CONTRACT_ID>" \
  --source-account "<ADMIN_IDENTITY>" \
  --network testnet \
  -- get_pending_upgrade

# 4. After unlock_at has passed, execute the upgrade
stellar contract invoke \
  --id "<CONTRACT_ID>" \
  --source-account "<ADMIN_IDENTITY>" \
  --network testnet \
  -- upgrade \
  --admin "<ADMIN_G_ADDRESS>" \
  --new_wasm_hash "<NEW_WASM_HASH_HEX>"
```

**Rollback steps:**

1. **Before the timelock executes:** cancel the pending proposal immediately so it can never be executed:
   ```bash
   stellar contract invoke \
     --id "<CONTRACT_ID>" \
     --source-account "<ADMIN_IDENTITY>" \
     --network testnet \
     -- cancel_upgrade \
     --admin "<ADMIN_G_ADDRESS>"
   ```
2. **Rolling back a fresh contract instance deploy (before cutover or after cutover):** point `SOROBAN_SMART_WALLET_FACTORY_ID` and `SOROBAN_SMART_WALLET_WASM_HASH` in `apps/api/.env` (or your runtime secret store) back to the previous known-good `C...` contract ID and WASM hash, restart the API and BullMQ workers, and confirm `resolveSorobanConfig()` reports zero `problems`.
3. **Rolling back an already-executed in-place WASM upgrade:** first extend the previous WASM hash's TTL (`stellar contract extend --wasm-hash "<PREVIOUS_WASM_HASH_HEX>" ...`, or re-upload the previous verified `.optimized.wasm` if archived), then submit `propose_upgrade` and (after the 48-hour timelock) `upgrade` back to `<PREVIOUS_WASM_HASH_HEX>`. Never attempt to bypass the timelock or mix Testnet and Mainnet artifacts during incident recovery.

## Ecosystem terms you'll see in discussions

- **Anchor** — a regulated business bridging Stellar assets and bank money
  (deposit naira → receive tokens, and back). The future cash-out leg.
- **SEPs** — Stellar Ecosystem Proposals, interop standards. Ones relevant
  to the roadmap: SEP-10 (auth), SEP-24/31 (anchor deposit/withdraw),
  SEP-2 (federated addresses like `ada*sendam.app`).
- **Explorer** — receipts link to [stellar.expert](https://stellar.expert);
  paste any tx hash or account there while debugging.

## SEP-10 REST authentication

REST clients authenticate ownership of a Stellar account; they never establish
identity with a phone number. WhatsApp remains a separate trusted path: Meta's
webhook signature authenticates the transport and the verified sender number is
the customer identity. A REST session cannot select or override that identity.

1. `GET /api/auth/challenge?account=G...` returns a short-lived SEP-10 challenge.
2. The wallet signs it and posts the XDR as `transaction` to `/api/auth/token`.
3. The response is a random, 15-minute bearer token; only its hash is stored.
4. Use it for wallet, PIN, and KYC routes. `/api/auth/logout` revokes it.

Challenges are consumed atomically. Expired, replayed, malformed, wrong-signer,
wrong-domain, and wrong-network challenges fail. Auth endpoints allow 10 attempts
per IP per minute, and important outcomes are recorded in `AuditLog`.

### Configuration, rollout, and recovery

Use a dedicated unfunded key for `STELLAR_AUTH_SIGNING_KEY`. Set
`STELLAR_HOME_DOMAIN` to the domain publishing `stellar.toml` and
`STELLAR_WEB_AUTH_DOMAIN` to the exact API host; its `WEB_AUTH_ENDPOINT` and
`SIGNING_KEY` must agree. Optional limits are
`STELLAR_AUTH_CHALLENGE_TTL_SECONDS` (30-900) and `REST_SESSION_TTL_MINUTES`
(1-60). Deploy the database migration and domain configuration before enabling
`ENABLE_WALLET_REST_API`. The flag is an operational kill switch, not auth.

Monitor `auth.verification.failed` audit events by IP and reason, HTTP 401/429
rates, and session creation volume. During an incident, disable the REST flag
and revoke active sessions with
`UPDATE "RestSession" SET "revokedAt" = NOW() WHERE "revokedAt" IS NULL`.
Rotate the signing key and `stellar.toml` together. Rotation invalidates open
challenges; revoke sessions explicitly if compromise is suspected.

## Protocol 30 Soroban contract deployment & upgrade rehearsal

SendAm's Soroban smart-wallet factory (`sendam_smart_wallet.wasm`, compiled to
the Protocol 30+ `wasm32v1-none` target) is built, optimized, deployed, and
recorded in `apps/api/.env` by `scripts/deploy-soroban.js`.

> **CRITICAL KEY SEPARATION WARNING (Testnet vs. Mainnet):**
> - **Never reuse Testnet secret keys (`S...`) on Mainnet (`public`) or vice versa.** Keep `SOROBAN_DEPLOYER_SECRET_KEY` isolated per environment in dedicated secret stores, and never reuse `STELLAR_AUTH_SIGNING_KEY` (SEP-10 unfunded auth key) as a funded Mainnet contract deployer.
> - `scripts/deploy-soroban.js` blocks Mainnet (`--network mainnet` / `--network public`) by default unless **both** the remote Soroban RPC `getNetwork()` passphrase equals `"Public Global Stellar Network ; September 2015"` **and** `--allow-mainnet` (or `STELLAR_ALLOW_MAINNET=true`) is explicitly passed.

### Supported CLI flags (`scripts/deploy-soroban.js`)

| Flag | Environment fallback | Default | Purpose |
|---|---|---|---|
| `--network <id>` | `SOROBAN_NETWORK` / `STELLAR_NETWORK` | `testnet` | Target network (`testnet`, `mainnet`, or `public`) |
| `--rpc-url <url>` | `SOROBAN_RPC_URL` | Profile RPC URL | Override Soroban RPC endpoint verified via `getNetwork()` |
| `--wasm <path>` | `SOROBAN_WASM_PATH` | `target/wasm32v1-none/release/sendam_smart_wallet.wasm` | Path to compiled `.wasm` artifact |
| `--env <path>` | `SOROBAN_ENV_PATH` | `apps/api/.env` | `.env` file updated with `SOROBAN_SMART_WALLET_FACTORY_ID` (`C...`) and `SOROBAN_SMART_WALLET_WASM_HASH` |
| `--secret-key <S...>` | `SOROBAN_DEPLOYER_SECRET_KEY` | `null` | Funded deployer secret key (prefer env var over shell history) |
| `--allow-mainnet` | `STELLAR_ALLOW_MAINNET=true` | `false` | Required safety gate before submitting to Mainnet |
| `--skip-build` | — | `false` | Skip `cargo build --target wasm32v1-none --release` when reusing a verified `.wasm` artifact |
| `--skip-optimize` | — | `false` | Skip `stellar contract optimize` / `soroban contract optimize` |
| `--dry-run` | — | `false` | Validate `\0asm` header + RPC passphrase and derive deterministic contract ID/hash without broadcasting |

### Step 1: Offline dry-run & Testnet deployment rehearsal

Always rehearse the exact `.wasm` artifact on Testnet before touching Mainnet:

```bash
# 1. Build, optimize, and run a zero-broadcast dry-run against Testnet RPC
node scripts/deploy-soroban.js \
  --network testnet \
  --env apps/api/.env.testnet \
  --dry-run

# 2. Fund a dedicated Testnet-only deployer key (never use Mainnet keys here)
stellar keys generate sendam-testnet-deployer --network testnet --fund
export SOROBAN_DEPLOYER_SECRET_KEY="$(stellar keys show sendam-testnet-deployer)"

# 3. Execute live Testnet upload + contract instance deployment
node scripts/deploy-soroban.js \
  --network testnet \
  --env apps/api/.env.testnet
```

### Step 2: WASM SHA-256 hash verification

Verify that the local optimized `.wasm` binary matches both `SOROBAN_SMART_WALLET_WASM_HASH`
written to `.env` and the bytecode installed on-ledger via `stellar-cli`:

```bash
# 1. Compute local SHA-256 digest of the optimized WASM artifact
shasum -a 256 target/wasm32v1-none/release/sendam_smart_wallet.optimized.wasm

# 2. Fetch installed WASM bytecode from Soroban RPC by hash and compare digests
source apps/api/.env.testnet
stellar contract fetch \
  --network testnet \
  --wasm-hash "$SOROBAN_SMART_WALLET_WASM_HASH" \
  --out-file /tmp/onchain_sendam_smart_wallet.wasm
shasum -a 256 /tmp/onchain_sendam_smart_wallet.wasm
```

Both SHA-256 digests must match byte-for-byte before promoting `--skip-build`
artifacts to Mainnet.

### Step 3: Contract archival protection & TTL extension (`stellar-cli`)

Soroban contract code (`ContractCode`) and contract instances (`ContractData`)
carry state archival TTL measured in ledgers (~5 seconds per ledger). Extend
both the uploaded WASM code entry and the live factory instance proactively
during deployments and scheduled maintenance:

```bash
# Extend both contract instance and installed WASM code TTL to 535,680 ledgers (~31 days)
stellar contract extend \
  --network testnet \
  --source-account sendam-testnet-deployer \
  --id "$SOROBAN_SMART_WALLET_FACTORY_ID" \
  --ledgers-to-extend 535680

stellar contract extend \
  --network testnet \
  --source-account sendam-testnet-deployer \
  --wasm-hash "$SOROBAN_SMART_WALLET_WASM_HASH" \
  --ledgers-to-extend 535680

# If an unextended Testnet/staging entry was archived, restore it before invoking
stellar contract restore \
  --network testnet \
  --source-account sendam-testnet-deployer \
  --id "$SOROBAN_SMART_WALLET_FACTORY_ID"
```

### Step 4: Mainnet deployment & upgrade promotion

Promote the exact verified `.optimized.wasm` binary using `--skip-build --skip-optimize`
so the byte-identical Testnet-audited artifact is uploaded to Mainnet:

```bash
# 1. Mainnet dry-run check (verifies Public Global Stellar Network passphrase)
node scripts/deploy-soroban.js \
  --network public \
  --rpc-url "$SOROBAN_MAINNET_RPC_URL" \
  --wasm target/wasm32v1-none/release/sendam_smart_wallet.optimized.wasm \
  --env apps/api/.env.production \
  --skip-build \
  --skip-optimize \
  --allow-mainnet \
  --dry-run

# 2. Live Mainnet deployment using an isolated Mainnet deployer secret
SOROBAN_DEPLOYER_SECRET_KEY="$MAINNET_SOROBAN_DEPLOYER_SECRET" \
node scripts/deploy-soroban.js \
  --network public \
  --rpc-url "$SOROBAN_MAINNET_RPC_URL" \
  --wasm target/wasm32v1-none/release/sendam_smart_wallet.optimized.wasm \
  --env apps/api/.env.production \
  --skip-build \
  --skip-optimize \
  --allow-mainnet

# 3. Immediately extend Mainnet contract & WASM code TTL
stellar contract extend \
  --network mainnet \
  --rpc-url "$SOROBAN_MAINNET_RPC_URL" \
  --network-passphrase "Public Global Stellar Network ; September 2015" \
  --source-account "$MAINNET_SOROBAN_DEPLOYER_SECRET" \
  --id "$SOROBAN_SMART_WALLET_FACTORY_ID" \
  --ledgers-to-extend 535680
```

### Step 5: Soroban contract rollback procedure

Keep the previous production `SOROBAN_SMART_WALLET_FACTORY_ID` and
`SOROBAN_SMART_WALLET_WASM_HASH` recorded in release notes before every upgrade:

1. **Application pointer rollback (immediate)**: Restore the previous known-good
   `SOROBAN_SMART_WALLET_FACTORY_ID` (`C...`) and `SOROBAN_SMART_WALLET_WASM_HASH`
   in `apps/api/.env` (or secret manager) and restart `apps/api` so new smart-wallet
   operations route back to the prior contract instance.
2. **In-place upgradeable contract rollback**: Because the previous WASM bytecode
   remains uploaded on-ledger under `<PREVIOUS_WASM_HASH>` (verify/extend its TTL
   first with `stellar contract extend --wasm-hash <PREVIOUS_WASM_HASH>`), invoke
   the contract's admin `upgrade` entrypoint via `stellar contract invoke`:
   ```bash
   stellar contract invoke \
     --network mainnet \
     --rpc-url "$SOROBAN_MAINNET_RPC_URL" \
     --network-passphrase "Public Global Stellar Network ; September 2015" \
     --source-account "$MAINNET_ADMIN_SECRET" \
     --id "$SOROBAN_SMART_WALLET_FACTORY_ID" \
     -- \
     upgrade \
     --new_wasm_hash "<PREVIOUS_WASM_HASH>"
   ```
3. **Post-rollback verification**: Run `stellar contract fetch --id "$SOROBAN_SMART_WALLET_FACTORY_ID"`
   and verify its SHA-256 digest matches `<PREVIOUS_WASM_HASH>` before re-enabling traffic.

## Further reading

- [Stellar developer docs](https://developers.stellar.org/docs)
- [JS SDK](https://stellar.github.io/js-stellar-sdk/) (`@stellar/stellar-sdk`)
- [Stellar Laboratory](https://laboratory.stellar.org) — build/inspect
  transactions by hand on testnet; the fastest way to learn the ledger
