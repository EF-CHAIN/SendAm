# Local-Currency Payout Partner Adapter Contract

SendAm pays recipients in local fiat corridors (such as NGN) through licensed payout partners behind a provider-neutral adapter contract (`apps/api/src/payout/`).

## Adapter Contract (`apps/api/src/payout/payoutAdapter.js`)

Every payout integration must pass `assertPayoutAdapter(adapter)` at startup and expose:

1. `quote({ sourceAsset, sourceAmount, targetCurrency })`
   - Returns `{ quoteId, rate, targetAmount, fee, expiresAt }`.
   - All monetary values (`sourceAmount`, `rate`, `targetAmount`, `fee`) are canonical decimal strings handled via `apps/api/src/utils/money.js` — never JavaScript floating-point numbers.
2. `initiatePayout({ quoteId, reference, recipient: { accountNumber, bankCode, accountName }, targetAmount })`
   - Returns `{ partnerReference, status }`.
   - Must be **idempotent on `reference`**: repeating a request with the same `reference` and payload returns the existing `{ partnerReference, status }` without initiating a duplicate transfer, while conflicting payloads for the same `reference` are rejected.
3. `getPayoutStatus(partnerReference)`
   - Returns `{ status, failureReason?, updatedAt }`.
4. `verifyConfirmation({ rawBody, headers })`
   - Verifies the signed status webhook against the raw request bytes and timestamp tolerance window, returning `{ eventId, partnerReference, reference?, status, failureReason?, updatedAt }` or throwing on tampered/stale signatures.

### Canonical Status Lifecycle

`PAYOUT_STATUSES`:
- `pending` — accepted and queued for submission
- `processing` — submitted to destination banking rail
- `paid` — settled to recipient bank account
- `failed` — rejected by partner or destination rail (`failureReason` populated)
- `reversed` — returned/reversed after initial submission (`failureReason` populated)

## Simulated Sandbox Adapter (`apps/api/src/payout/sandboxPayoutAdapter.js`)

The `sandbox` adapter is a deterministic, **SIMULATED** test double (`simulated: true` on every response):

- **Callback signing**: HMAC-SHA256 over `${timestamp}.${rawBody}` using `PAYOUT_SANDBOX_SECRET`, sent in `X-Payout-Signature: sha256=<hex>` and `X-Payout-Timestamp: <unix seconds>`.
- **Magic account numbers** (`SANDBOX_MAGIC_ACCOUNTS`) for deterministic test coverage:
  - `0000000000` (`FAILED`): settles immediately as `failed` (`SANDBOX_ACCOUNT_REJECTED`)
  - `1111111111` (`SLOW`): remains `processing` to exercise slow/polling paths
  - `2222222222` (`REVERSED`): returns `reversed` (`SANDBOX_PAYOUT_REVERSED`)
  - `3333333333` (`PENDING`): remains `pending`
  - Any other account number: settles as `paid`
- **Mainnet guard**: `apps/api/src/payout/index.js` refuses to load `sandbox` whenever `NODE_ENV=production` and the configured Stellar network resolves to `public` (mainnet).

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PAYOUT_PROVIDER` | `sandbox` | Active payout adapter (`sandbox` only until live partner integrations land) |
| `PAYOUT_SANDBOX_SECRET` | _(unset)_ | HMAC-SHA256 secret for signing and verifying simulated sandbox callbacks |
| `PAYOUT_WEBHOOK_TOLERANCE_SEC` | `300` | Maximum allowed age/skew (in seconds) for signed payout callbacks |
