# Tabletop Exercise Template: Stellar Horizon Outage & KMS Throttling

> Template for exercising coordinated payment-settlement and key-management
> degradation when Stellar Horizon is unreachable or returning 5xx while
> KMS envelope encryption/decryption calls are throttled.

- **Date:** YYYY-MM-DD
- **Facilitator:** Engineering lead / Security lead
- **Participants:** Payments lead, on-call engineer, security lead, compliance officer (observer)
- **Runbooks exercised:**
  - [Payment Outage Response §4a](../../OPERATOR-RECOVERY-PLAYBOOK.md#4a-stellar-settlement-failures)
  - [Encrypted Key Decryption Failure §3b](../../OPERATOR-RECOVERY-PLAYBOOK.md#3b-encrypted-key-unreadable--decryption-failure)
  - [Queue Failure Response §7a](../../OPERATOR-RECOVERY-PLAYBOOK.md#7a-whatsapp-messages-not-processed)
  - [Key Management Incident Response §13](../../OPERATOR-RECOVERY-PLAYBOOK.md#13-key-management-incident-response)
- **Duration:** 60 minutes

## Scenario

Primary Stellar Horizon (`STELLAR_HORIZON_URL`) begins returning HTTP 503/504
timeouts during peak transfer traffic, leaving outbound USDC settlements stuck
in `pending`/`processing` and stalling the deposit poller. Ten minutes later,
elevated retry traffic and concurrent KYC document / wallet secret operations
trigger KMS rate-limiting (`ThrottlingException` / HTTP 429 from `KMS_PROVIDER`),
causing wallet key decryption and KYC document encryption failures.

## Detection Signals

| Signal | Source / Alert | Expected Threshold / Symptom |
|--------|----------------|------------------------------|
| Horizon submission timeouts | `SendAmHighLatency`, `SendAmHighHttpErrorRate`, `stellar_submit_failed` logs | Outbound Horizon calls exceed `HORIZON_TIMEOUT_MS` (default 10s) or fail with 5xx/network errors |
| Deposit sweep lag | `SendAmDepositSweepStale` | Deposit poller checkpoint falls behind expected cadence |
| Queue backlog growth | `SendAmQueueLagHigh`, `SendAmQueueFailures` | BullMQ payment and webhook retry queues accumulate waiting/delayed jobs |
| KMS throttling & decrypt errors | `SendAmCriticalDependencyDown`, `crypto_decrypt_failed` logs | Spike in KMS `ThrottlingException` / 429 responses during wallet secret decrypt or `documentStorage` envelope crypto |
| System health degradation | `GET /api/admin/system-health` | Dependency probes report Horizon or KMS degraded while `database: ok` |

## Exercise Flow & Mitigation Steps

### 1. Detection & Triage (0–10 min)
1. Acknowledge `SendAmDepositSweepStale`, `SendAmQueueLagHigh`, and `SendAmCriticalDependencyDown` alerts.
2. Locate the governing procedures in the [Runbook Registry](../RUNBOOK-REGISTRY.md).
3. Query `GET /api/admin/system-health` and `GET /api/admin/stats` to distinguish Horizon settlement failures from database outages.
4. Check Stellar network status and probe configured endpoints (`STELLAR_HORIZON_URL` and any failover entries in `HORIZON_URLS`):
   ```bash
   curl -sS -m 5 "$STELLAR_HORIZON_URL/"
   ```
5. Inspect application logs for `stellar_submit_failed` alongside KMS throttling / `crypto_decrypt_failed` errors to confirm whether key material is intact (throttling) vs. mismatched (`keyVersion` drift).

### 2. Containment & Mitigation (10–25 min)
1. **Do NOT rotate `ENCRYPTION_KEY` or `AWS_KMS_KEY_ID`** during active throttling (§3b / §13). Confirm `KMS_PROVIDER` and `KMS_KEY_VERSIONS` are unchanged.
2. **Failover Horizon if a healthy secondary exists:** Verify secondary endpoints in `HORIZON_URLS` return current ledger headers before promoting a healthy endpoint via configuration rollback/rollout.
3. **Shed non-essential KMS pressure:**
   - Pause bulk retries or manual backfills so wallet decryption calls do not amplify KMS 429 storms.
   - Defer non-urgent admin KYC document downloads/uploads (`apps/api/src/compliance/documentStorage.js`) until KMS error rates drop.
   - Request a temporary AWS KMS / Vault Transit quota increase if throttling persists under baseline traffic.
4. **Prevent duplicate payments (§4a / §4d):** Do **not** blindly batch-retry stuck payments via `POST /api/admin/payments/stuck/:id/retry` before confirming transaction hash / idempotency status on Horizon.

### 3. Recovery & Verification Checks (25–45 min)
1. Confirm Horizon health probe succeeds and ledger sequence numbers advance normally.
2. Confirm KMS throttling errors drop to zero and wallet decrypt / KYC envelope operations succeed without `crypto_decrypt_failed`.
3. Inspect stuck transactions and reconcile before retrying or resolving:
   ```text
   GET  /api/admin/payments/stuck
   GET  /api/admin/ledger/discrepancies
   POST /api/admin/reconciliation/trigger
   GET  /api/admin/reconciliation/checkpoints
   ```
4. For confirmed unsettled transactions (verified absent on Horizon), retry individually or mark for refund (`POST /api/admin/payments/stuck/:id/resolve` followed by `POST /api/admin/transactions/:id/refund` with an explicit `reason`).
5. Verify queue drain (`SendAmQueueLagHigh` and `SendAmDepositSweepStale` clear) and zero new `SendAmHighHttpErrorRate` alerts for at least 15 minutes.
6. Record incident closure in the audit log (`admin.incident.payment_outage_resolved`).

### 4. Communication & Post-Incident Review (45–60 min)
1. Draft the internal P0/P1 update and (if outage exceeds threshold) customer-facing WhatsApp notice using [Communication Templates §10](../../OPERATOR-RECOVERY-PLAYBOOK.md#10-communication-templates).
2. Capture timeline, root cause, blast radius, and action items for the 48-hour post-incident review ([§11](../../OPERATOR-RECOVERY-PLAYBOOK.md#11-post-incident-review)).

## Findings Template

| # | Finding | Severity | Action |
|---|---------|----------|--------|
| 1 | _Record runbook gaps, missing alerts, or unclear failover thresholds observed during the drill._ | High / Medium / Low | _Concrete remediation task_ |

## Follow-up Actions Template

| # | Action | Owner | Due date | Status |
|---|--------|-------|----------|--------|
| 1 | _Follow-up task_ | _Role / Name_ | YYYY-MM-DD | Open |

## Sign-off

- Facilitator:
- Payments lead:
- Security lead:
- On-call engineer:
