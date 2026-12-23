# Architecture

This document describes how SendAm is structured today based on the code in
this repository, including the runtime processes, frontends, undeployed Soroban
contracts, and modules that exist on disk but are not wired into running code
paths.

## System overview

The `Procfile` defines two separate processes:

- `web`: `npm start --workspace=apps/api` (HTTP API, webhooks, REST endpoints)
- `worker`: `npm run start:worker --workspace=apps/api` (`apps/api/src/worker.js`, BullMQ processors and scheduled jobs — see `docs/BACKGROUND-WORKERS.md`)

Redis sits between the API and worker processes for BullMQ job queues.

```mermaid
flowchart LR
    subgraph Clients["Frontend Apps & Surfaces"]
        WA["WhatsApp user"] --> META["Meta Cloud API webhook"]
        SIM["Chat simulator (apps/chat-sim)"] -.-> SIMAPI["POST /api/sim/message"]
        ADMIN["Admin dashboard (apps/admin)"] --> ADMINAPI["/api/admin/*"]
        LAND["Landing app (apps/landing)"] --> RECAPI["GET /api/receipts/:id"]
        CLIENT["Wallet / REST client"] --> AUTHAPI["/api/auth/* (SEP-10 sessions)"]
    end

    subgraph API["API process (web)"]
        META --> WH["webhook.controller"]
        WH --> Q["queue.service (BullMQ producer)"]
        SIMAPI -.-> AS_API["assistant.service"]
        ADMINAPI --> DB
        RECAPI --> DB
        AUTHAPI --> DB
    end

    Q --> REDIS[("Redis (BullMQ)")]
    REDIS --> WORKER

    subgraph WORKER["Worker process (apps/api/src/worker.js)"]
        JB["jobs (whatsapp-inbound, deposits.jobs.js)"]
        JB --> AS["assistant.service"]
        AS --> RR["recipientResolver"]
        AS --> CP["compliance.service"]
        AS --> PO["payment.orchestrator"]
        PO --> WS["wallet.service (only module touching keys)"]
        WS --> SA["stellar.adapter (only module touching SDK)"]
    end

    SA --> HZ[("Horizon (Stellar network)")]
    HZ --> JB

    WS --> DB[("PostgreSQL (Prisma)")]
    PO --> DB
    CP --> DB
    JB --> DB
```

The chat simulator path (dotted) is dev-only unless `ENABLE_CHAT_SIM=true`.

### Additional API surfaces

- **Public receipts API** (`/api/receipts` in `apps/api/src/app.js`): serves shareable transaction receipts.
- **SEP-10 REST session API** (`/auth` and `/api/auth` in `apps/api/src/app.js`, implemented in `apps/api/src/routes/auth.routes.js`): handles challenge/session auth.
- **Horizon deposit polling** (`apps/api/src/jobs/deposits.jobs.js`): polls Horizon for incoming deposits to managed wallets and credits recognized assets using canonical asset identity checks.

## Wallets: direct custody on Stellar

SendAm generates and holds each user's keys itself — there is no managed
Wallet-as-a-Service provider in the loop. All Stellar-specific logic lives
in one adapter, `apps/api/src/wallet/stellar.adapter.js`:

```js
{
  chain,                                  // 'stellar'
  createWallet(),                         // -> { publicKey, secretKey }
  getBalance(publicKey),                  // -> native XLM balance
  getBalances(publicKey),                 // -> [{ asset, value }] for configured assets
  submitPayment({ secretKey, destination, amount, asset }),
  establishTrustline({ secretKey, assetCode }),  // changeTrust — built, idempotent
  resolveAsset(assetCode),               // asset code -> SDK Asset
  validateAddress(address),
  fundTestnetAccount(publicKey),         // testnet-only convenience
}
```

`apps/api/src/wallet/wallet.service.js` is the only module that talks to the
adapter; product code never imports the Stellar SDK directly. Destinations are
Stellar `G...` StrKey addresses, validated before any payment is prepared.

Canonical asset identities live in `apps/api/src/wallet/assetIdentity.js`,
which defines three trusted asset codes:

- **XLM** — native asset (no issuer; canonical key `stellar:<network>:XLM`).
- **USDC** — issued asset resolved from per-network `usdcIssuer` (`STELLAR_USDC_ISSUER` on mainnet, profile default on testnet).
- **EURC** — issued asset resolved from per-network `eurcIssuer` in `config/networkProfiles.js`.

`NGNT` is not in `TRUSTED_ISSUERS`; deployments can optionally configure it
via `STELLAR_NGNT_ISSUER` (`config.stellar.pathIssuers`).

Private keys are encrypted (AES-256-GCM, `apps/api/src/services/crypto.service.js`)
before being stored in the `Wallet` table — plaintext keys never leave
`apps/api/src/wallet/wallet.service.js`.

An earlier iteration ran a second chain (Lisk) behind a chain-registry
abstraction. That was removed so the product is Stellar-only. An earlier
direction also explored managed custody via Thirdweb Engine / Openfort; that
is not part of this codebase.

## Contracts

`contracts/` contains a Soroban Rust workspace with seven crates:

- `contracts/attestation` — on-chain attestation contract (`contracts/attestation/src/lib.rs`).
- `contracts/common` — shared governance, timelock, and upgradeable contract primitives (`contracts/common/src/upgrade.rs`).
- `contracts/escrow` — escrow contract with timelock support (`contracts/escrow/src/lib.rs`, `contracts/escrow/src/timelock.rs`).
- `contracts/escrow-harness` — escrow test harness contract (`contracts/escrow-harness/src/lib.rs`).
- `contracts/oracle` — on-chain FX rate oracle for payment corridors (`contracts/oracle/src/lib.rs`).
- `contracts/settlement` — settlement contract with fee basis-point handling (`contracts/settlement/src/lib.rs`).
- `contracts/smart-wallet` — smart wallet and factory modules (`contracts/smart-wallet/src/wallet.rs`, `contracts/smart-wallet/src/factory.rs`).

**None of these contracts are deployed.** In `apps/api/.env.example` (lines
97–103), every `SOROBAN_*_CONTRACT_ID` / `SOROBAN_SMART_WALLET_FACTORY_ID` /
`SOROBAN_SMART_WALLET_WASM_HASH` value is empty. No workflow in
`.github/workflows/` builds, checks, or tests `contracts/`.

## Present but not wired

The following modules exist under `apps/api/src` but are not imported by any
running code path (`require(...)` search across `apps/api/src` returned zero
callers except where noted):

- `apps/api/src/wallet/hotWalletPool.js` — hot wallet pooling helper (not imported anywhere in `apps/api/src`).
- `apps/api/src/wallet/hdWallet.js` — HD wallet derivation helper (not imported anywhere in `apps/api/src`).
- `apps/api/src/wallet/passkeyAdapter.js` — passkey wallet adapter (not imported anywhere in `apps/api/src`).
- `apps/api/src/blockchain/soroban.simulator.js` — local Soroban simulation helper (not imported anywhere in `apps/api/src`).
- `apps/api/src/blockchain/eventListener.js` — Soroban event polling listener (not imported anywhere in `apps/api/src`).
- `apps/api/src/blockchain/soroban.client.js` — Soroban RPC client (only imported by `apps/api/src/blockchain/eventListener.js`, which is itself unused).
- `apps/api/src/services/sep6.client.js` — SEP-6 programmatic deposit/withdrawal client (not imported anywhere in `apps/api/src`).
- `apps/api/src/services/sep12.client.js` — SEP-12 KYC API client (not imported anywhere in `apps/api/src`).
- `apps/api/src/services/sep31.client.js` — SEP-31 cross-border payment client (not imported anywhere in `apps/api/src`).

## What's in this repo

Everything that makes SendAm's payment flow work is in this repository:
wallet creation, balance checks, deposit polling, payment orchestration, the
WhatsApp command flow, recipient resolution (saved contacts to raw address),
compliance/KYC gating (local tier/limit/risk-scoring logic), the admin
dashboard (`apps/admin`), the landing app (`apps/landing`), and the dev-only
chat simulator (`apps/chat-sim`). KYC identity verification itself is
delegated to a provider (Smile ID / Dojah).

## Why this shape

- **Reviewability.** Anyone can read exactly how SendAm talks to Stellar
  and decides what happens to a payment.
- **Safety.** Wallet private keys stay encrypted at rest and are only ever
  decrypted inside `apps/api/src/wallet/wallet.service.js` for the duration of
  a signing operation.
- **Extensibility.** `apps/api/src/wallet/stellar.adapter.js` and
  `apps/api/src/wallet/assetIdentity.js` are the seams for additional assets
  and capabilities without touching unrelated code.
