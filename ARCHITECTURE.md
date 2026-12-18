# Architecture

This document describes how SendAm's backend is structured internally, and
the boundary between what ships in this open-source repository and what
runs as a privately-operated service.

## System overview

SendAm runs as two processes that share PostgreSQL and Redis: the API
(`apps/api/src/server.js`, the `web` entry in `Procfile`) and the background
worker (`apps/api/src/worker.js`, the `worker` entry). See
[docs/BACKGROUND-WORKERS.md](docs/BACKGROUND-WORKERS.md).

```mermaid
flowchart LR
    subgraph Surfaces
        WA["WhatsApp user"]
        SIM["Chat simulator (dev only)<br/>apps/chat-sim"]
        ADMIN["Admin dashboard<br/>apps/admin"]
        LANDING["Landing app<br/>apps/landing"]
        CLIENT["Receipt checkers and<br/>wallet sign-in clients"]
    end

    META["WhatsApp Cloud API"]

    subgraph API["API process (server.js)"]
        WH["/webhook<br/>webhook.controller"]
        SIMAPI["/api/sim<br/>only if the chat sim is enabled"]
        ADMINAPI["/api/admin"]
        COMPLIANCE["/api/compliance"]
        RECEIPTS["/api/receipts/:id<br/>public"]
        AUTH["/auth and /api/auth<br/>SEP-10 and REST sessions"]
    end

    REDIS[("Redis / BullMQ")]

    subgraph WORKER["Worker process (worker.js)"]
        PROC["WhatsApp job processor<br/>assistant.service"]
        PO["payment.orchestrator"]
        DEP["Deposit poller<br/>jobs/deposits.jobs.js"]
        WS["wallet.service"]
        SA["stellar.adapter"]
    end

    DB[("PostgreSQL<br/>Prisma")]
    HZ[("Horizon<br/>Stellar network")]

    WA <--> META
    META --> WH
    WH --> REDIS
    REDIS --> PROC
    PROC --> PO
    PO --> WS
    WS --> SA
    SA --> HZ
    DEP --> HZ
    PROC --> META
    DEP --> META

    SIM -.-> SIMAPI
    ADMIN --> ADMINAPI
    LANDING --> COMPLIANCE
    CLIENT --> RECEIPTS
    CLIENT --> AUTH

    API --> DB
    WORKER --> DB
```

The simulator path (dotted) is for development: `/api/sim` is mounted only
when the chat simulator feature is enabled (`apps/api/src/app.js`).

Deposits are found by polling, not pushed: `jobs/deposits.jobs.js` reads each
wallet's payments from Horizon on an interval, records them, and notifies the
owner.

## Wallets: direct custody on Stellar

SendAm generates and holds each user's keys itself — there is no managed
Wallet-as-a-Service provider in the loop. All Stellar-specific logic lives
in one adapter, `apps/api/src/wallet/stellar.adapter.js`:

```js
{
  chain,                                  // 'stellar'
  createWallet(),                         // -> { publicKey, secretKey }
  getBalance(publicKey),                  // -> native XLM balance
  getBalances(publicKey),                 // -> [{ asset, value, ... }] for XLM and issued assets
  submitPayment({ secretKey, destination, amount, asset }),
  establishTrustline({ secretKey, assetCode }),  // changeTrust — built, idempotent
  resolveAsset(assetCode, { path }),     // 'XLM' or 'USDC'; other configured assets for path payments
  validateAddress(address),
  fundTestnetAccount(publicKey),         // testnet-only convenience
}
```

`wallet.service.js` handles wallet creation, funding and trustlines. It is not
the only caller of the adapter (for example `payment/payment.orchestrator.js`
and `whatsapp/assistant.service.js` also load it), and several modules use the
Stellar SDK directly. Destinations are Stellar `G...` StrKey addresses,
validated before a payment is prepared.

Three assets have a fixed place in the code (`apps/api/src/wallet/assetIdentity.js`):

- **XLM**, the native asset.
- **USDC**, trusted only from the issuer configured for the current network.
  `wallet.service.js` opens the USDC trustline when a wallet is provisioned.
- **EURC**, trusted only from its configured issuer. The adapter accepts it
  in path payments, not as a direct send.

Other codes can be added per deployment through configured path issuers (for
example `STELLAR_NGNT_ISSUER`), and are also limited to path payments.

An earlier iteration ran a second chain (Lisk) behind a chain-registry
abstraction, with rail selection deciding which network settled a payment.
That was removed deliberately: a second chain doubled the custody, audit,
and asset-support surface without adding user value, so the product is now
Stellar-only and the code is flattened to match (the history is preserved
in git if a multi-chain seam is ever needed again).

Private keys are encrypted (AES-256-GCM, `services/crypto.service.js`)
before being stored in the `Wallet` table. They are decrypted server-side when
needed, for example in `wallet.service.js`, `payment/payment.orchestrator.js`
and `wallet/mnemonic.service.js` (mnemonic export).

An earlier direction also explored managed custody via Thirdweb Engine /
Openfort (Wallet-as-a-Service). That approach is not part of this codebase —
direct custody was chosen instead so wallet behavior (funding, native-asset
transfers) isn't dependent on a third-party provider's API.

## What's in this repo

Everything that makes SendAm's payment flow work is in this repository:
wallet creation, balance checks, payment orchestration, the WhatsApp command
flow, recipient resolution (saved contacts → raw address), compliance/KYC
gating (local tier/limit/risk-scoring logic), and the admin dashboard.
KYC identity verification itself is delegated to a provider (Smile ID /
Dojah) — this repo holds the tier/limit/risk logic, not the identity checks.

## Present but not wired

These modules are under `apps/api/src`, but no running code path imports them:

| Module | What it is for |
| --- | --- |
| `apps/api/src/wallet/hotWalletPool.js` | A capped pool of hot wallets with replenishment from cold storage |
| `apps/api/src/wallet/hdWallet.js` | Deterministic key derivation (BIP-39 / SEP-0005) |
| `apps/api/src/wallet/passkeyAdapter.js` | Passkey (WebAuthn P-256) signing for smart wallets |
| `apps/api/src/blockchain/soroban.simulator.js` | Simulating Soroban transactions and estimating their fees |
| `apps/api/src/blockchain/eventListener.js` | Polling Soroban contract events into a queue |
| `apps/api/src/blockchain/soroban.client.js` | Soroban RPC client, imported only by `eventListener.js` |
| `apps/api/src/services/sep6.client.js` | Anchor deposits and withdrawals over SEP-6 |
| `apps/api/src/services/sep12.client.js` | Sending customer KYC data to an anchor over SEP-12 |
| `apps/api/src/services/sep31.client.js` | Cross-border payments through an anchor over SEP-31 |

## Contracts

`contracts/` is a Soroban (Rust) workspace, listed in the root `Cargo.toml`.
None of these contracts is configured as deployed: the `SOROBAN_*` contract
ids and wasm hash in `apps/api/.env.example` are empty. No workflow in
`.github/workflows/` builds or tests them.

| Crate | What it is for |
| --- | --- |
| `contracts/smart-wallet` | Smart wallet with signer management, and the factory that deploys it |
| `contracts/escrow` | Holds a deposit until it is released or refunded, with an arbiter |
| `contracts/settlement` | Settles payments per corridor and splits fees |
| `contracts/attestation` | Records identity attestations made by authorised signers |
| `contracts/oracle` | FX rate feed with a staleness limit |
| `contracts/common` | Shared admin and timelocked upgrade code |
| `contracts/escrow-harness` | A second escrow with disputes and expiry extension, whose tests include a re-entrancy attack token |

## Why this shape

- **Reviewability.** Anyone can read exactly how SendAm talks to Stellar
  and decides what happens to a payment, because that code is the
  whole point of being open source here.
- **Safety.** Wallet private keys stay encrypted at rest.
- **Extensibility.** The adapter interface (`stellar.adapter.js`) and
  `resolveAsset()` are the seams for the next asset or capability — they
  slot in without touching unrelated code.
