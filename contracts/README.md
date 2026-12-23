# SendAm Soroban Smart Contracts

This directory contains Soroban smart contracts and shared libraries for SendAm's on-chain settlement and governance rails.

## Workspace Layout

- `contracts/common`: Common governance, timelock, and upgradeable contract primitives (`contracts/common/src/upgrade.rs`).
- `contracts/oracle`: On-chain FX Rate Oracle for corridor feeds like NGN/XLM and GHS/USDC (`contracts/oracle/src/lib.rs`).

## Upgradeable Contract Pattern (`contracts/common/src/upgrade.rs`)

Mainnet contracts require secure bug fixes and code updates without sacrificing decentralization or user fund safety. The `UpgradeManager` provides a two-step timelocked upgrade pattern:

### Security Guardrails

1. **Admin Authorization**: Code upgrades can only be proposed and executed by the verified administrator address (`admin.require_auth()`).
2. **48-Hour Timelock**: Upgrades enforce a mandatory 48-hour delay (`172,800` seconds) between proposal and execution.
3. **Audit Trail Events**:
   - `propose`: Emitted when an upgrade is scheduled with target WASM hash and unlock timestamp.
   - `cancel`: Emitted if an admin cancels a scheduled upgrade prior to execution.
   - `upgrade`: Emitted upon successful execution with `(old_wasm_hash, new_wasm_hash)`.
4. **WASM Replacement**: Invokes `env.deployer().update_current_contract_wasm()` to atomically upgrade contract bytecode in place while preserving contract storage.

### Usage in Contracts

```rust
use sendam_contract_common::{UpgradeManager, Upgradeable, UpgradeProposal, UpgradeError};

#[contract]
pub struct MyContract;

#[contractimpl]
impl Upgradeable for MyContract {
    fn init(env: Env, admin: Address, initial_wasm_hash: BytesN<32>) {
        UpgradeManager::init(&env, &admin, &initial_wasm_hash).unwrap();
    }

    fn get_admin(env: Env) -> Address {
        UpgradeManager::get_admin(&env).unwrap()
    }

    fn set_admin(env: Env, current_admin: Address, new_admin: Address) {
        UpgradeManager::set_admin(&env, &current_admin, &new_admin).unwrap();
    }

    fn propose_upgrade(env: Env, admin: Address, new_wasm_hash: BytesN<32>) -> u64 {
        UpgradeManager::propose_upgrade(&env, &admin, &new_wasm_hash).unwrap()
    }

    fn cancel_upgrade(env: Env, admin: Address) {
        UpgradeManager::cancel_upgrade(&env, &admin).unwrap();
    }

    fn get_pending_upgrade(env: Env) -> Option<UpgradeProposal> {
        UpgradeManager::get_pending_upgrade(&env)
    }

    fn get_wasm_hash(env: Env) -> BytesN<32> {
        UpgradeManager::get_current_wasm_hash(&env)
    }

    fn upgrade(env: Env, admin: Address, new_wasm_hash: BytesN<32>) {
        UpgradeManager::upgrade(&env, &admin, &new_wasm_hash).unwrap();
    }
}
```

### Two-step admin transfer

`set_admin` changes the admin in one call. A mistyped address then owns the contract, nobody can sign for it, and upgrades can never be authorized again. Hand the role over in two steps instead:

```rust
use sendam_contract_common::{accept_admin, cancel_admin_transfer, get_pending_admin, propose_admin};

// 1. The current admin offers the role. Nothing changes hands yet.
pub fn propose_admin(env: Env, current_admin: Address, pending_admin: Address) -> Result<(), UpgradeError> {
    propose_admin(&env, &current_admin, &pending_admin)
}

// 2. The offered address accepts, with its own signature. Only now does the role move.
pub fn accept_admin(env: Env, pending_admin: Address) -> Result<(), UpgradeError> {
    accept_admin(&env, &pending_admin)
}

// The current admin can withdraw an offer that has not been accepted.
pub fn cancel_admin_transfer(env: Env, current_admin: Address) -> Result<(), UpgradeError> {
    cancel_admin_transfer(&env, &current_admin)
}
```

- Proposing again replaces an open offer; only the latest one can be accepted.
- An address that cannot sign can never accept, so the role cannot be sent somewhere it cannot be used from.
- `set_admin` clears an open offer, so an offer made by an outgoing admin cannot be accepted later.
- Events: `AdminTransferProposed`, `AdminTransferAccepted`, `AdminTransferCancelled`.

## Rate Oracle Contract (`contracts/oracle/src/lib.rs`)

Provides tamper-resistant, verifiable on-chain FX rate feeds for cross-border African payment corridors (`NGN/XLM`, `GHS/USDC`).

### Security Features

1. **Signer Verification**: Only authorized feeder identities (addresses or verified Ed25519 keypairs) can publish rates (`signer.require_auth()`).
2. **Heartbeat / Staleness Enforcement**: Queries via `get_rate(base, quote)` automatically disallow prices older than the configurable threshold (default: 300 seconds / 5 minutes) via `OracleError::PriceStale`.
3. **Monotonic Sequence**: Rejects timestamps older than previous updates or in the future beyond permitted clock drift.
4. **Single & Batch Invocations**: Supports updating individual corridor rates (`set_rate`) or atomic batch updates (`set_rates`).

### Multi-feed median

The single-feed path trusts whichever authorized signer wrote last. For settlements, a pair can instead have up to five publishers that each post their own quote, and the contract gives a price only when enough of them are fresh and agree:

```rust
// Admin, once per pair and publisher:
oracle.add_pair_publisher(&admin, &ngn, &usdc, &publisher_a);

// Each publisher, as often as it has a price:
oracle.submit_quote(&publisher_a, &ngn, &usdc, &rate, &7, &timestamp);

// Anyone:
let median = oracle.get_median_rate(&ngn, &usdc); // rate, decimals, timestamp, quotes_used, stale, outliers
```

1. Quotes older than `max_age_secs`, judged by `env.ledger().timestamp()` and never by storage TTL, are left out.
2. Quotes further than `max_deviation_bps` from the median of the fresh quotes are left out as outliers.
3. The median of the rest is the price. Fewer than `min_publishers` fresh quotes is `InsufficientQuotes`; fewer than `min_publishers` that agree is `QuotesDiverge`.

Defaults: the contract's staleness threshold, 200 bps and 2 publishers. An admin changes them with `set_median_config`.

### Usage Example

```rust
use sendam_contract_oracle::{RateOracleClient, RateUpdate};

// Querying on-chain rate
let rate = oracle_client.get_rate(&Symbol::new(&env, "NGN"), &Symbol::new(&env, "XLM"));
```

## Smart Wallet: Spend Caps and Freeze (`contracts/smart-wallet/src/wallet.rs`)

A wallet signer is either uncapped, with full authority, or capped: limited to `daily_cap` of one token per rolling 24-hour window.

- `add_capped_signer` adds a signer that is capped from the start (a session key, a second device). `set_spend_cap` caps or re-caps an existing signer, `remove_spend_cap` lifts a cap.
- A capped signer can only call `transfer(signer, signature, token, to, amount)`. `execute` and every settings call refuse it with `SignerRestricted`, so it cannot raise its own cap, add a signer or unfreeze.
- The window opens with the signer's first transfer and lasts 86,400 ledger seconds. Spend is tracked per signer in persistent storage (`DailySpend`), and the entries' TTL is extended on every write.
- At least one signer must stay uncapped.

`freeze(guardian)` (the guardian's own authorization) or `freeze_signed` (an uncapped signer's signature) stops `transfer` and `execute` for every signer. Only an uncapped signer can `unfreeze`; the guardian can stop the wallet but not start it.

Settings calls carry a signature over `(wallet, wallet, "<function>", [args], nonce)`, the same payload format `execute` uses, and use up the nonce. `transfer` checks the freeze, the signature, the nonce and the cap before it calls the token.
