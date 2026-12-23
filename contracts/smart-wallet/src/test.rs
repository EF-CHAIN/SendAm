#![cfg(test)]
extern crate std;

use ed25519_dalek::{Signer as _, SigningKey as Ed25519SigningKey};
use p256::ecdsa::{
    signature::hazmat::PrehashSigner, Signature as P256Signature, SigningKey as P256SigningKey,
};
use sha2::{Digest, Sha256};
use soroban_sdk::{
    contract, contractimpl, contracttype, testutils::Address as _, Address, Bytes, BytesN, Env,
    IntoVal, Symbol, TryFromVal, Val, Vec,
};

use crate::{
    factory::{SmartWalletFactory, SmartWalletFactoryClient},
    wallet::{
        build_execution_payload, SignaturePayload, SignerKey, SmartWalletContract,
        SmartWalletContractClient, SmartWalletError, WebAuthnSignature,
    },
};

mod smart_wallet_wasm {
    soroban_sdk::contractimport!(
        file = "../../target/wasm32v1-none/release/sendam_smart_wallet.wasm"
    );
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CounterKey {
    Value,
    LastCaller,
}

#[contract]
pub struct MockTargetContract;

#[contractimpl]
impl MockTargetContract {
    pub fn increment(env: Env, caller: Address, step: u32) -> u32 {
        caller.require_auth();
        let current: u32 = env
            .storage()
            .instance()
            .get(&CounterKey::Value)
            .unwrap_or(0);
        let updated = current + step;
        env.storage().instance().set(&CounterKey::Value, &updated);
        env.storage()
            .instance()
            .set(&CounterKey::LastCaller, &caller);
        updated
    }

    pub fn get_value(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&CounterKey::Value)
            .unwrap_or(0)
    }

    pub fn get_last_caller(env: Env) -> Option<Address> {
        env.storage().instance().get(&CounterKey::LastCaller)
    }
}

fn generate_ed25519_pair(env: &Env, seed: [u8; 32]) -> (Ed25519SigningKey, SignerKey) {
    let signing_key = Ed25519SigningKey::from_bytes(&seed);
    let verifying_key = signing_key.verifying_key();
    let pk_bytes = BytesN::from_array(env, &verifying_key.to_bytes());
    (signing_key, SignerKey::Ed25519(pk_bytes))
}

fn sign_ed25519(env: &Env, signing_key: &Ed25519SigningKey, payload: &Bytes) -> SignaturePayload {
    let mut raw = std::vec![0u8; payload.len() as usize];
    payload.copy_into_slice(&mut raw);
    let sig = signing_key.sign(&raw);
    SignaturePayload::Ed25519(BytesN::from_array(env, &sig.to_bytes()))
}

fn generate_secp256r1_pair(env: &Env, seed: [u8; 32]) -> (P256SigningKey, SignerKey) {
    let signing_key = P256SigningKey::from_slice(&seed).expect("valid p256 secret");
    let verifying_key = signing_key.verifying_key();
    let encoded_point = verifying_key.to_encoded_point(false);
    let mut uncompressed = [0u8; 65];
    uncompressed.copy_from_slice(encoded_point.as_bytes());
    (
        signing_key,
        SignerKey::Secp256r1(BytesN::from_array(env, &uncompressed)),
    )
}

fn sign_secp256r1_raw(
    env: &Env,
    signing_key: &P256SigningKey,
    payload: &Bytes,
) -> SignaturePayload {
    let mut raw = std::vec![0u8; payload.len() as usize];
    payload.copy_into_slice(&mut raw);
    let digest = Sha256::digest(&raw);
    let (sig, _): (P256Signature, _) = signing_key
        .sign_prehash(&digest)
        .expect("secp256r1 prehash sign");
    let normalized = sig.normalize_s().unwrap_or(sig);
    let sig_bytes: [u8; 64] = normalized.to_bytes().into();
    SignaturePayload::Secp256r1(BytesN::from_array(env, &sig_bytes))
}

fn sign_webauthn_passkey(
    env: &Env,
    signing_key: &P256SigningKey,
    payload: &Bytes,
    user_present: bool,
) -> SignaturePayload {
    let mut raw_payload = std::vec![0u8; payload.len() as usize];
    payload.copy_into_slice(&mut raw_payload);
    let challenge_hash = Sha256::digest(&raw_payload);

    // 37-byte authenticator data: 32-byte rpIdHash + 1-byte flags + 4-byte signCount
    let mut auth_data = [0u8; 37];
    auth_data[32] = if user_present { 0x05 } else { 0x00 }; // UP (0x01) + UV (0x04)

    // Embed the 32-byte challenge digest inside client_data_json
    let mut client_data = std::vec::Vec::new();
    client_data.extend_from_slice(b"{\"type\":\"webauthn.get\",\"challenge\":\"");
    client_data.extend_from_slice(&challenge_hash);
    client_data.extend_from_slice(b"\",\"origin\":\"https://sendam.app\"}");

    let client_data_hash = Sha256::digest(&client_data);
    let mut signed_message = std::vec::Vec::with_capacity(37 + 32);
    signed_message.extend_from_slice(&auth_data);
    signed_message.extend_from_slice(&client_data_hash);

    let final_digest = Sha256::digest(&signed_message);
    let (sig, _): (P256Signature, _) = signing_key
        .sign_prehash(&final_digest)
        .expect("webauthn prehash sign");
    let normalized = sig.normalize_s().unwrap_or(sig);
    let sig_bytes: [u8; 64] = normalized.to_bytes().into();

    SignaturePayload::WebAuthn(WebAuthnSignature {
        authenticator_data: Bytes::from_slice(env, &auth_data),
        client_data_json: Bytes::from_slice(env, &client_data),
        signature: BytesN::from_array(env, &sig_bytes),
    })
}

#[test]
fn test_factory_deploys_deterministic_smart_wallets_and_prevents_duplicates() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let wasm_hash = env.deployer().upload_contract_wasm(smart_wallet_wasm::WASM);

    let factory_id = env.register(SmartWalletFactory, ());
    let factory = SmartWalletFactoryClient::new(&env, &factory_id);

    factory.init_factory(&admin, &Some(wasm_hash));
    assert_eq!(factory.get_wallet_count(), 0);

    // Prevent duplicate factory initialization
    let dup_init = factory.try_init_factory(&admin, &None);
    assert_eq!(dup_init, Err(Ok(SmartWalletError::AlreadyInitialized)));

    let salt_1 = BytesN::from_array(&env, &[1u8; 32]);
    let (_, passkey_signer) = generate_secp256r1_pair(&env, [11u8; 32]);

    // Predicted address matches actual deployed address
    let predicted_address = factory.get_deployed_address(&salt_1);
    let deployed_address = factory.deploy_wallet(&salt_1, &passkey_signer);
    assert_eq!(predicted_address, deployed_address);
    assert_eq!(factory.get_wallet(&salt_1), Some(deployed_address.clone()));
    assert_eq!(factory.get_wallet_count(), 1);

    // Verify deployed proxy wallet is initialized with the passkey signer
    let wallet_client = SmartWalletContractClient::new(&env, &deployed_address);
    let signers = wallet_client.get_signers();
    assert_eq!(signers.len(), 1);
    assert_eq!(signers.get(0), Some(passkey_signer.clone()));
    assert_eq!(wallet_client.get_nonce(), 0);

    // Deploying again with the same salt fails with WalletAlreadyDeployed
    let duplicate_res = factory.try_deploy_wallet(&salt_1, &passkey_signer);
    assert_eq!(
        duplicate_res,
        Err(Ok(SmartWalletError::WalletAlreadyDeployed))
    );
}

#[test]
fn test_smart_wallet_executes_transactions_with_webauthn_passkey_and_ed25519() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let wasm_hash = env.deployer().upload_contract_wasm(smart_wallet_wasm::WASM);

    let factory_id = env.register(SmartWalletFactory, ());
    let factory = SmartWalletFactoryClient::new(&env, &factory_id);
    factory.init_factory(&admin, &Some(wasm_hash));

    let (p256_sk, passkey_signer) = generate_secp256r1_pair(&env, [22u8; 32]);
    let salt = BytesN::from_array(&env, &[2u8; 32]);
    let wallet_addr = factory.deploy_wallet(&salt, &passkey_signer);
    let wallet = SmartWalletContractClient::new(&env, &wallet_addr);

    let target_id = env.register(MockTargetContract, ());
    let target = MockTargetContractClient::new(&env, &target_id);

    // Build invocation args: increment(wallet_addr, 15)
    let fn_name = Symbol::new(&env, "increment");
    let mut args: Vec<Val> = Vec::new(&env);
    args.push_back(wallet_addr.clone().into_val(&env));
    args.push_back(15u32.into_val(&env));

    // 1. Execute via WebAuthn passkey signature (nonce = 0)
    let payload_0 = build_execution_payload(&env, &wallet_addr, &target_id, &fn_name, &args, 0);
    let webauthn_sig = sign_webauthn_passkey(&env, &p256_sk, &payload_0, true);

    let res_val = wallet.execute(&target_id, &fn_name, &args, &passkey_signer, &webauthn_sig);
    let new_counter: u32 = u32::try_from_val(&env, &res_val).unwrap();
    assert_eq!(new_counter, 15);
    assert_eq!(target.get_value(), 15);
    assert_eq!(target.get_last_caller(), Some(wallet_addr.clone()));
    assert_eq!(wallet.get_nonce(), 1);

    // 2. Replay attack with the same signature must fail because nonce advanced to 1
    // (ed25519/secp256r1 host trap on digest mismatch or invalid signature)
    let replay_attempt =
        wallet.try_execute(&target_id, &fn_name, &args, &passkey_signer, &webauthn_sig);
    assert!(replay_attempt.is_err());

    // 3. Add a backup Ed25519 signer and execute transaction with it (nonce = 1)
    let (ed_sk, ed_signer) = generate_ed25519_pair(&env, [33u8; 32]);
    wallet.add_signer(&ed_signer);
    assert_eq!(wallet.get_signers().len(), 2);

    let payload_1 = build_execution_payload(&env, &wallet_addr, &target_id, &fn_name, &args, 1);
    let ed_sig = sign_ed25519(&env, &ed_sk, &payload_1);

    let res_val_2 = wallet.execute(&target_id, &fn_name, &args, &ed_signer, &ed_sig);
    let new_counter_2: u32 = u32::try_from_val(&env, &res_val_2).unwrap();
    assert_eq!(new_counter_2, 30);
    assert_eq!(wallet.get_nonce(), 2);

    // 4. Execute with direct secp256r1 signature (nonce = 2)
    let payload_2 = build_execution_payload(&env, &wallet_addr, &target_id, &fn_name, &args, 2);
    let raw_p256_sig = sign_secp256r1_raw(&env, &p256_sk, &payload_2);

    let res_val_3 = wallet.execute(&target_id, &fn_name, &args, &passkey_signer, &raw_p256_sig);
    let new_counter_3: u32 = u32::try_from_val(&env, &res_val_3).unwrap();
    assert_eq!(new_counter_3, 45);
    assert_eq!(wallet.get_nonce(), 3);
}

#[test]
fn test_signer_management_and_edge_case_validations() {
    let env = Env::default();
    env.mock_all_auths();

    let wallet_id = env.register(SmartWalletContract, ());
    let wallet = SmartWalletContractClient::new(&env, &wallet_id);

    // Calling methods before initialization returns NotInitialized
    assert_eq!(
        wallet.try_get_nonce(),
        Err(Ok(SmartWalletError::NotInitialized))
    );

    // Reject malformed secp256r1 key that does not start with 0x04
    let mut bad_pk = [0u8; 65];
    bad_pk[0] = 0x02;
    let invalid_signer = SignerKey::Secp256r1(BytesN::from_array(&env, &bad_pk));
    assert_eq!(
        wallet.try_init(&invalid_signer),
        Err(Ok(SmartWalletError::InvalidKeyLength))
    );

    let (p256_sk, passkey_signer) = generate_secp256r1_pair(&env, [44u8; 32]);
    wallet.init(&passkey_signer);

    // Cannot remove the last remaining signer
    assert_eq!(
        wallet.try_remove_signer(&passkey_signer),
        Err(Ok(SmartWalletError::CannotRemoveLastSigner))
    );

    // Cannot add duplicate signer
    assert_eq!(
        wallet.try_add_signer(&passkey_signer),
        Err(Ok(SmartWalletError::SignerAlreadyExists))
    );

    // Add second signer, then remove first signer
    let (_, ed_signer) = generate_ed25519_pair(&env, [55u8; 32]);
    wallet.add_signer(&ed_signer);
    wallet.remove_signer(&passkey_signer);
    assert_eq!(wallet.get_signers().len(), 1);

    // Removed signer can no longer verify signatures
    let msg = Bytes::from_slice(&env, b"test-challenge");
    let sig = sign_webauthn_passkey(&env, &p256_sk, &msg, true);
    assert_eq!(
        wallet.try_verify_signature(&passkey_signer, &msg, &sig),
        Err(Ok(SmartWalletError::SignerNotFound))
    );

    // WebAuthn signature without User Present (UP) flag is rejected
    let wallet_2_id = env.register(SmartWalletContract, ());
    let wallet_2 = SmartWalletContractClient::new(&env, &wallet_2_id);
    wallet_2.init(&passkey_signer);
    let sig_no_up = sign_webauthn_passkey(&env, &p256_sk, &msg, false);
    assert_eq!(
        wallet_2.try_verify_signature(&passkey_signer, &msg, &sig_no_up),
        Err(Ok(SmartWalletError::InvalidSignature))
    );
}

// --- #1095: per-signer rolling 24h spend caps and the emergency freeze ---

mod spend_caps {
    use super::*;
    use crate::wallet::{DailySpend, SpendCapConfig, WalletDataKey, WalletTransferEvent};
    use soroban_sdk::{
        testutils::{storage::Persistent as _, Events as _, Ledger as _},
        token::{StellarAssetClient, TokenClient},
        Event as _,
    };

    const START: u64 = 1_700_000_000;
    const DAY: u64 = 86_400;
    const FUNDS: i128 = 1_000_000;

    /// A wallet holding `FUNDS` of a token, with one uncapped signer (the owner).
    /// No authorization is mocked after setup: every call below stands on real signatures.
    struct Fixture {
        env: Env,
        wallet_addr: Address,
        token: Address,
        owner_sk: Ed25519SigningKey,
        owner: SignerKey,
        recipient: Address,
    }

    impl Fixture {
        fn new() -> Self {
            let env = Env::default();
            env.ledger().set_timestamp(START);
            let wallet_addr = env.register(SmartWalletContract, ());
            let (owner_sk, owner) = generate_ed25519_pair(&env, [41u8; 32]);
            SmartWalletContractClient::new(&env, &wallet_addr).init(&owner);

            let issuer = Address::generate(&env);
            let token = env.register_stellar_asset_contract_v2(issuer).address();
            env.mock_all_auths();
            StellarAssetClient::new(&env, &token).mint(&wallet_addr, &FUNDS);
            env.set_auths(&[]);

            let recipient = Address::generate(&env);
            Self {
                env,
                wallet_addr,
                token,
                owner_sk,
                owner,
                recipient,
            }
        }

        fn wallet(&self) -> SmartWalletContractClient<'_> {
            SmartWalletContractClient::new(&self.env, &self.wallet_addr)
        }

        fn balance(&self, of: &Address) -> i128 {
            TokenClient::new(&self.env, &self.token).balance(of)
        }

        fn advance(&self, secs: u64) {
            self.env
                .ledger()
                .set_timestamp(self.env.ledger().timestamp() + secs);
        }

        /// Sign a call from the wallet to `target` at the wallet's current nonce.
        fn sign(
            &self,
            sk: &Ed25519SigningKey,
            target: &Address,
            function: &str,
            args: &Vec<Val>,
        ) -> SignaturePayload {
            let payload = build_execution_payload(
                &self.env,
                &self.wallet_addr,
                target,
                &Symbol::new(&self.env, function),
                args,
                self.wallet().get_nonce(),
            );
            sign_ed25519(&self.env, sk, &payload)
        }

        fn transfer_sig(
            &self,
            sk: &Ed25519SigningKey,
            token: &Address,
            amount: i128,
        ) -> SignaturePayload {
            let mut args: Vec<Val> = Vec::new(&self.env);
            args.push_back(self.wallet_addr.clone().into_val(&self.env));
            args.push_back(self.recipient.clone().into_val(&self.env));
            args.push_back(amount.into_val(&self.env));
            self.sign(sk, token, "transfer", &args)
        }

        /// `signer` sends `amount` of the fixture's token to the recipient.
        fn send(
            &self,
            sk: &Ed25519SigningKey,
            signer: &SignerKey,
            amount: i128,
        ) -> Result<(), SmartWalletError> {
            let sig = self.transfer_sig(sk, &self.token, amount);
            match self
                .wallet()
                .try_transfer(signer, &sig, &self.token, &self.recipient, &amount)
            {
                Ok(Ok(())) => Ok(()),
                Err(Ok(e)) => Err(e),
                other => panic!("unexpected result: {:?}", other),
            }
        }

        fn cap_args(&self, signer: &SignerKey, token: &Address, cap: i128) -> Vec<Val> {
            let mut args: Vec<Val> = Vec::new(&self.env);
            args.push_back(signer.clone().into_val(&self.env));
            args.push_back(token.clone().into_val(&self.env));
            args.push_back(cap.into_val(&self.env));
            args
        }

        /// The owner adds a new signer capped at `cap` of the fixture's token.
        fn add_capped(&self, seed: u8, cap: i128) -> (Ed25519SigningKey, SignerKey) {
            let (sk, signer) = generate_ed25519_pair(&self.env, [seed; 32]);
            let args = self.cap_args(&signer, &self.token, cap);
            let sig = self.sign(
                &self.owner_sk,
                &self.wallet_addr,
                "add_capped_signer",
                &args,
            );
            self.wallet()
                .add_capped_signer(&self.owner, &sig, &signer, &self.token, &cap);
            (sk, signer)
        }

        fn set_cap(&self, signer: &SignerKey, cap: i128) {
            let args = self.cap_args(signer, &self.token, cap);
            let sig = self.sign(&self.owner_sk, &self.wallet_addr, "set_spend_cap", &args);
            self.wallet()
                .set_spend_cap(&self.owner, &sig, signer, &self.token, &cap);
        }

        fn set_guardian(&self) -> Address {
            let guardian = Address::generate(&self.env);
            let mut args: Vec<Val> = Vec::new(&self.env);
            args.push_back(Some(guardian.clone()).into_val(&self.env));
            let sig = self.sign(&self.owner_sk, &self.wallet_addr, "set_guardian", &args);
            self.wallet()
                .set_guardian(&self.owner, &sig, &Some(guardian.clone()));
            guardian
        }

        fn empty_sig(&self, sk: &Ed25519SigningKey, function: &str) -> SignaturePayload {
            self.sign(sk, &self.wallet_addr, function, &Vec::new(&self.env))
        }

        fn owner_freezes(&self) {
            let sig = self.empty_sig(&self.owner_sk, "freeze");
            self.wallet().freeze_signed(&self.owner, &sig);
        }

        fn owner_unfreezes(&self) {
            let sig = self.empty_sig(&self.owner_sk, "unfreeze");
            self.wallet().unfreeze(&self.owner, &sig);
        }
    }

    #[test]
    fn test_uncapped_signer_transfers_without_a_limit() {
        let f = Fixture::new();
        assert_eq!(f.send(&f.owner_sk, &f.owner, 600_000), Ok(()));
        assert_eq!(f.send(&f.owner_sk, &f.owner, 400_000), Ok(()));

        assert_eq!(f.balance(&f.recipient), FUNDS);
        assert_eq!(f.balance(&f.wallet_addr), 0);
        assert_eq!(f.wallet().get_nonce(), 2);
        assert_eq!(f.wallet().get_spend_cap(&f.owner), None);
        assert_eq!(f.wallet().get_remaining_allowance(&f.owner), None);
    }

    #[test]
    fn test_transfer_emits_a_typed_event() {
        let f = Fixture::new();
        f.send(&f.owner_sk, &f.owner, 250).unwrap();
        assert_eq!(
            f.env.events().all().filter_by_contract(&f.wallet_addr),
            [WalletTransferEvent {
                token: f.token.clone(),
                to: f.recipient.clone(),
                amount: 250,
                nonce: 0,
            }
            .to_xdr(&f.env, &f.wallet_addr)]
        );
    }

    #[test]
    fn test_capped_signer_spends_up_to_its_cap_and_no_further() {
        let f = Fixture::new();
        let (sk, signer) = f.add_capped(51, 100);
        assert_eq!(
            f.wallet().get_spend_cap(&signer),
            Some(SpendCapConfig {
                token: f.token.clone(),
                daily_cap: 100
            })
        );
        assert_eq!(f.wallet().get_remaining_allowance(&signer), Some(100));

        assert_eq!(f.send(&sk, &signer, 40), Ok(()));
        assert_eq!(f.wallet().get_remaining_allowance(&signer), Some(60));
        // Exactly up to the cap is allowed.
        assert_eq!(f.send(&sk, &signer, 60), Ok(()));
        assert_eq!(f.wallet().get_remaining_allowance(&signer), Some(0));
        assert_eq!(
            f.wallet().get_daily_spend(&signer),
            DailySpend {
                window_start: START,
                spent: 100
            }
        );

        // One more unit is refused, and nothing moves.
        let nonce = f.wallet().get_nonce();
        assert_eq!(
            f.send(&sk, &signer, 1),
            Err(SmartWalletError::SpendCapExceeded)
        );
        assert_eq!(f.balance(&f.recipient), 100);
        assert_eq!(f.wallet().get_nonce(), nonce);
        assert_eq!(f.wallet().get_daily_spend(&signer).spent, 100);
    }

    #[test]
    fn test_a_single_transfer_over_the_cap_is_refused() {
        let f = Fixture::new();
        let (sk, signer) = f.add_capped(51, 100);
        assert_eq!(
            f.send(&sk, &signer, 101),
            Err(SmartWalletError::SpendCapExceeded)
        );
        assert_eq!(f.balance(&f.recipient), 0);
        assert_eq!(f.wallet().get_daily_spend(&signer).spent, 0);
    }

    #[test]
    fn test_window_rolls_over_after_24_hours() {
        let f = Fixture::new();
        let (sk, signer) = f.add_capped(51, 100);
        assert_eq!(f.send(&sk, &signer, 100), Ok(()));

        // One second before the window ends: still spent.
        f.advance(DAY - 1);
        assert_eq!(f.wallet().get_remaining_allowance(&signer), Some(0));
        assert_eq!(
            f.send(&sk, &signer, 1),
            Err(SmartWalletError::SpendCapExceeded)
        );

        // At 24 hours the window has ended and the full cap is back.
        f.advance(1);
        assert_eq!(f.wallet().get_remaining_allowance(&signer), Some(100));
        assert_eq!(f.send(&sk, &signer, 70), Ok(()));
        assert_eq!(
            f.wallet().get_daily_spend(&signer),
            DailySpend {
                window_start: START + DAY,
                spent: 70
            }
        );
        assert_eq!(f.balance(&f.recipient), 170);
    }

    #[test]
    fn test_window_opens_at_the_first_transfer_not_when_the_cap_is_set() {
        let f = Fixture::new();
        let (sk, signer) = f.add_capped(51, 100);
        f.advance(10 * 3_600);
        assert_eq!(f.send(&sk, &signer, 100), Ok(()));
        assert_eq!(
            f.wallet().get_daily_spend(&signer).window_start,
            START + 10 * 3_600
        );

        // 23 hours after the transfer (33 after the cap was set): still the same window.
        f.advance(23 * 3_600);
        assert_eq!(
            f.send(&sk, &signer, 1),
            Err(SmartWalletError::SpendCapExceeded)
        );
        f.advance(3_600);
        assert_eq!(f.send(&sk, &signer, 1), Ok(()));
    }

    #[test]
    fn test_caps_are_tracked_per_signer() {
        let f = Fixture::new();
        let (sk_a, a) = f.add_capped(51, 100);
        let (sk_b, b) = f.add_capped(52, 30);

        assert_eq!(f.send(&sk_a, &a, 100), Ok(()));
        // A being spent out does not touch B, and B's smaller cap is its own.
        assert_eq!(f.send(&sk_b, &b, 30), Ok(()));
        assert_eq!(
            f.send(&sk_b, &b, 1),
            Err(SmartWalletError::SpendCapExceeded)
        );
        assert_eq!(
            f.send(&sk_a, &a, 1),
            Err(SmartWalletError::SpendCapExceeded)
        );
        // The owner is not limited by either.
        assert_eq!(f.send(&f.owner_sk, &f.owner, 5_000), Ok(()));
        assert_eq!(f.balance(&f.recipient), 5_130);
    }

    #[test]
    fn test_capped_signer_cannot_use_execute() {
        let f = Fixture::new();
        let (sk, signer) = f.add_capped(51, 100);

        // The same token transfer, attempted through the generic path.
        let mut args: Vec<Val> = Vec::new(&f.env);
        args.push_back(f.wallet_addr.clone().into_val(&f.env));
        args.push_back(f.recipient.clone().into_val(&f.env));
        args.push_back(500_000i128.into_val(&f.env));
        let sig = f.sign(&sk, &f.token, "transfer", &args);
        assert_eq!(
            f.wallet()
                .try_execute(
                    &f.token,
                    &Symbol::new(&f.env, "transfer"),
                    &args,
                    &signer,
                    &sig
                )
                .err(),
            Some(Ok(SmartWalletError::SignerRestricted))
        );
        assert_eq!(f.balance(&f.recipient), 0);
    }

    #[test]
    fn test_capped_signer_cannot_change_the_wallets_settings() {
        let f = Fixture::new();
        let (sk, signer) = f.add_capped(51, 100);
        let w = f.wallet();

        // Raise its own cap.
        let args = f.cap_args(&signer, &f.token, 1_000_000);
        let sig = f.sign(&sk, &f.wallet_addr, "set_spend_cap", &args);
        assert_eq!(
            w.try_set_spend_cap(&signer, &sig, &signer, &f.token, &1_000_000),
            Err(Ok(SmartWalletError::SignerRestricted))
        );
        // Lift its own cap.
        let mut one: Vec<Val> = Vec::new(&f.env);
        one.push_back(signer.clone().into_val(&f.env));
        let sig = f.sign(&sk, &f.wallet_addr, "remove_spend_cap", &one);
        assert_eq!(
            w.try_remove_spend_cap(&signer, &sig, &signer),
            Err(Ok(SmartWalletError::SignerRestricted))
        );
        // Add another signer.
        let (_, other) = generate_ed25519_pair(&f.env, [77u8; 32]);
        let args = f.cap_args(&other, &f.token, 1_000_000);
        let sig = f.sign(&sk, &f.wallet_addr, "add_capped_signer", &args);
        assert_eq!(
            w.try_add_capped_signer(&signer, &sig, &other, &f.token, &1_000_000),
            Err(Ok(SmartWalletError::SignerRestricted))
        );
        // Replace the guardian, freeze, unfreeze.
        let mut none: Vec<Val> = Vec::new(&f.env);
        none.push_back(Option::<Address>::None.into_val(&f.env));
        let sig = f.sign(&sk, &f.wallet_addr, "set_guardian", &none);
        assert_eq!(
            w.try_set_guardian(&signer, &sig, &None),
            Err(Ok(SmartWalletError::SignerRestricted))
        );
        let sig = f.empty_sig(&sk, "freeze");
        assert_eq!(
            w.try_freeze_signed(&signer, &sig),
            Err(Ok(SmartWalletError::SignerRestricted))
        );
        f.owner_freezes();
        let sig = f.empty_sig(&sk, "unfreeze");
        assert_eq!(
            w.try_unfreeze(&signer, &sig),
            Err(Ok(SmartWalletError::SignerRestricted))
        );
        assert!(w.is_frozen());
        assert_eq!(w.get_spend_cap(&signer).unwrap().daily_cap, 100);
    }

    #[test]
    fn test_cap_is_for_one_token() {
        let f = Fixture::new();
        let (sk, signer) = f.add_capped(51, 100);

        let other_token = f
            .env
            .register_stellar_asset_contract_v2(Address::generate(&f.env))
            .address();
        f.env.mock_all_auths();
        StellarAssetClient::new(&f.env, &other_token).mint(&f.wallet_addr, &FUNDS);
        f.env.set_auths(&[]);

        let sig = f.transfer_sig(&sk, &other_token, 10);
        assert_eq!(
            f.wallet()
                .try_transfer(&signer, &sig, &other_token, &f.recipient, &10),
            Err(Ok(SmartWalletError::TokenNotAllowed))
        );
        assert_eq!(
            TokenClient::new(&f.env, &other_token).balance(&f.recipient),
            0
        );

        // The owner can send any token.
        let sig = f.transfer_sig(&f.owner_sk, &other_token, 10);
        f.wallet()
            .transfer(&f.owner, &sig, &other_token, &f.recipient, &10);
        assert_eq!(
            TokenClient::new(&f.env, &other_token).balance(&f.recipient),
            10
        );
    }

    #[test]
    fn test_changing_a_cap_keeps_what_was_spent() {
        let f = Fixture::new();
        let (sk, signer) = f.add_capped(51, 100);
        assert_eq!(f.send(&sk, &signer, 60), Ok(()));

        // Lowered below what was already spent: nothing more today.
        f.set_cap(&signer, 50);
        assert_eq!(f.wallet().get_remaining_allowance(&signer), Some(0));
        assert_eq!(
            f.send(&sk, &signer, 1),
            Err(SmartWalletError::SpendCapExceeded)
        );

        // Raised: the difference becomes available, not a fresh cap.
        f.set_cap(&signer, 80);
        assert_eq!(f.wallet().get_remaining_allowance(&signer), Some(20));
        assert_eq!(
            f.send(&sk, &signer, 21),
            Err(SmartWalletError::SpendCapExceeded)
        );
        assert_eq!(f.send(&sk, &signer, 20), Ok(()));
    }

    #[test]
    fn test_removing_a_cap_gives_full_authority() {
        let f = Fixture::new();
        let (sk, signer) = f.add_capped(51, 100);
        assert_eq!(f.send(&sk, &signer, 100), Ok(()));

        let mut args: Vec<Val> = Vec::new(&f.env);
        args.push_back(signer.clone().into_val(&f.env));
        let sig = f.sign(&f.owner_sk, &f.wallet_addr, "remove_spend_cap", &args);
        f.wallet().remove_spend_cap(&f.owner, &sig, &signer);

        assert_eq!(f.wallet().get_spend_cap(&signer), None);
        assert_eq!(f.wallet().get_daily_spend(&signer).spent, 0);
        assert_eq!(f.send(&sk, &signer, 50_000), Ok(()));

        // Nothing left to remove.
        let sig = f.sign(&f.owner_sk, &f.wallet_addr, "remove_spend_cap", &args);
        assert_eq!(
            f.wallet().try_remove_spend_cap(&f.owner, &sig, &signer),
            Err(Ok(SmartWalletError::SignerNotFound))
        );
    }

    #[test]
    fn test_one_signer_must_stay_uncapped() {
        let f = Fixture::new();
        let args = f.cap_args(&f.owner, &f.token, 100);
        let sig = f.sign(&f.owner_sk, &f.wallet_addr, "set_spend_cap", &args);
        assert_eq!(
            f.wallet()
                .try_set_spend_cap(&f.owner, &sig, &f.owner, &f.token, &100),
            Err(Ok(SmartWalletError::LastUnrestrictedSigner))
        );
        // Still true with a capped signer beside it.
        f.add_capped(51, 100);
        let sig = f.sign(&f.owner_sk, &f.wallet_addr, "set_spend_cap", &args);
        assert_eq!(
            f.wallet()
                .try_set_spend_cap(&f.owner, &sig, &f.owner, &f.token, &100),
            Err(Ok(SmartWalletError::LastUnrestrictedSigner))
        );
        assert_eq!(f.wallet().get_spend_cap(&f.owner), None);
    }

    #[test]
    fn test_remove_signer_keeps_an_uncapped_signer_and_clears_the_cap() {
        let f = Fixture::new();
        let (sk, capped) = f.add_capped(51, 100);
        assert_eq!(f.send(&sk, &capped, 30), Ok(()));

        // remove_signer is authorized by the wallet address, as before this change.
        f.env.mock_all_auths();
        assert_eq!(
            f.wallet().try_remove_signer(&f.owner),
            Err(Ok(SmartWalletError::LastUnrestrictedSigner))
        );
        f.wallet().remove_signer(&capped);
        f.env.set_auths(&[]);

        assert_eq!(f.wallet().get_signers().len(), 1);
        assert_eq!(f.wallet().get_spend_cap(&capped), None);
        assert_eq!(f.wallet().get_daily_spend(&capped).spent, 0);
        assert_eq!(
            f.send(&sk, &capped, 1),
            Err(SmartWalletError::SignerNotFound)
        );
    }

    #[test]
    fn test_add_capped_signer_validation() {
        let f = Fixture::new();
        let (_, existing) = f.add_capped(51, 100);
        let w = f.wallet();

        let args = f.cap_args(&existing, &f.token, 100);
        let sig = f.sign(&f.owner_sk, &f.wallet_addr, "add_capped_signer", &args);
        assert_eq!(
            w.try_add_capped_signer(&f.owner, &sig, &existing, &f.token, &100),
            Err(Ok(SmartWalletError::SignerAlreadyExists))
        );

        let (_, fresh) = generate_ed25519_pair(&f.env, [53u8; 32]);
        for cap in [0i128, -5] {
            let args = f.cap_args(&fresh, &f.token, cap);
            let sig = f.sign(&f.owner_sk, &f.wallet_addr, "add_capped_signer", &args);
            assert_eq!(
                w.try_add_capped_signer(&f.owner, &sig, &fresh, &f.token, &cap),
                Err(Ok(SmartWalletError::InvalidAmount))
            );
            let args = f.cap_args(&existing, &f.token, cap);
            let sig = f.sign(&f.owner_sk, &f.wallet_addr, "set_spend_cap", &args);
            assert_eq!(
                w.try_set_spend_cap(&f.owner, &sig, &existing, &f.token, &cap),
                Err(Ok(SmartWalletError::InvalidAmount))
            );
        }
        // A cap for a key that is not a signer.
        let args = f.cap_args(&fresh, &f.token, 100);
        let sig = f.sign(&f.owner_sk, &f.wallet_addr, "set_spend_cap", &args);
        assert_eq!(
            w.try_set_spend_cap(&f.owner, &sig, &fresh, &f.token, &100),
            Err(Ok(SmartWalletError::SignerNotFound))
        );
        assert_eq!(w.get_signers().len(), 2);
    }

    #[test]
    fn test_transfer_amount_must_be_positive() {
        let f = Fixture::new();
        for amount in [0i128, -1] {
            assert_eq!(
                f.send(&f.owner_sk, &f.owner, amount),
                Err(SmartWalletError::InvalidAmount)
            );
        }
    }

    #[test]
    fn test_signatures_cannot_be_replayed_or_reused_for_other_calls() {
        let f = Fixture::new();
        let (sk, signer) = f.add_capped(51, 100);
        let w = f.wallet();

        let sig = f.transfer_sig(&sk, &f.token, 10);
        w.transfer(&signer, &sig, &f.token, &f.recipient, &10);
        // The same signature again: the nonce has moved on.
        assert!(w
            .try_transfer(&signer, &sig, &f.token, &f.recipient, &10)
            .is_err());

        // A signature for 10 does not authorize 90, or another recipient.
        let sig = f.transfer_sig(&sk, &f.token, 10);
        assert!(w
            .try_transfer(&signer, &sig, &f.token, &f.recipient, &90)
            .is_err());
        let thief = Address::generate(&f.env);
        assert!(w
            .try_transfer(&signer, &sig, &f.token, &thief, &10)
            .is_err());

        // Somebody who is not a signer.
        let (outsider_sk, outsider) = generate_ed25519_pair(&f.env, [99u8; 32]);
        let sig = f.transfer_sig(&outsider_sk, &f.token, 10);
        assert_eq!(
            w.try_transfer(&outsider, &sig, &f.token, &f.recipient, &10),
            Err(Ok(SmartWalletError::SignerNotFound))
        );
        // An outsider's signature presented under the owner's key.
        assert!(w
            .try_transfer(&f.owner, &sig, &f.token, &f.recipient, &10)
            .is_err());

        // An admin signature is used up too: the owner's cap change cannot be replayed later.
        let args = f.cap_args(&signer, &f.token, 500);
        let raise = f.sign(&f.owner_sk, &f.wallet_addr, "set_spend_cap", &args);
        w.set_spend_cap(&f.owner, &raise, &signer, &f.token, &500);
        f.set_cap(&signer, 20);
        assert!(w
            .try_set_spend_cap(&f.owner, &raise, &signer, &f.token, &500)
            .is_err());
        assert_eq!(w.get_spend_cap(&signer).unwrap().daily_cap, 20);

        assert_eq!(f.balance(&f.recipient), 10);
        assert_eq!(f.balance(&thief), 0);
    }

    #[test]
    fn test_a_failed_token_transfer_does_not_use_up_the_cap() {
        let f = Fixture::new();
        let (sk, signer) = f.add_capped(51, 5_000_000);
        // Within the cap, but more than the wallet holds: the token refuses.
        let sig = f.transfer_sig(&sk, &f.token, FUNDS + 1);
        assert!(f
            .wallet()
            .try_transfer(&signer, &sig, &f.token, &f.recipient, &(FUNDS + 1))
            .is_err());
        assert_eq!(f.wallet().get_daily_spend(&signer).spent, 0);
        assert_eq!(f.wallet().get_remaining_allowance(&signer), Some(5_000_000));
        assert_eq!(f.balance(&f.wallet_addr), FUNDS);
    }

    #[test]
    fn test_guardian_freeze_stops_every_signer() {
        let f = Fixture::new();
        let (sk, capped) = f.add_capped(51, 100);
        let guardian = f.set_guardian();
        assert_eq!(f.wallet().get_guardian(), Some(guardian.clone()));
        assert!(!f.wallet().is_frozen());

        f.env.mock_all_auths();
        f.wallet().freeze(&guardian);
        f.env.set_auths(&[]);
        assert!(f.wallet().is_frozen());

        // Capped and uncapped signers alike, through transfer and through execute.
        assert_eq!(f.send(&sk, &capped, 1), Err(SmartWalletError::WalletFrozen));
        assert_eq!(
            f.send(&f.owner_sk, &f.owner, 1),
            Err(SmartWalletError::WalletFrozen)
        );
        let mut args: Vec<Val> = Vec::new(&f.env);
        args.push_back(f.wallet_addr.clone().into_val(&f.env));
        args.push_back(f.recipient.clone().into_val(&f.env));
        args.push_back(1i128.into_val(&f.env));
        let sig = f.sign(&f.owner_sk, &f.token, "transfer", &args);
        assert_eq!(
            f.wallet()
                .try_execute(
                    &f.token,
                    &Symbol::new(&f.env, "transfer"),
                    &args,
                    &f.owner,
                    &sig
                )
                .err(),
            Some(Ok(SmartWalletError::WalletFrozen))
        );
        assert_eq!(f.balance(&f.recipient), 0);
        assert_eq!(f.balance(&f.wallet_addr), FUNDS);

        // An uncapped signer lifts it, and the wallet works again.
        f.owner_unfreezes();
        assert!(!f.wallet().is_frozen());
        assert_eq!(f.send(&sk, &capped, 1), Ok(()));
        assert_eq!(f.send(&f.owner_sk, &f.owner, 1), Ok(()));
    }

    #[test]
    fn test_only_the_guardian_can_call_freeze() {
        let f = Fixture::new();
        let stranger = Address::generate(&f.env);

        // No guardian set: nobody can use `freeze`.
        f.env.mock_all_auths();
        assert_eq!(
            f.wallet().try_freeze(&stranger),
            Err(Ok(SmartWalletError::NotGuardian))
        );
        f.env.set_auths(&[]);

        let guardian = f.set_guardian();
        f.env.mock_all_auths();
        assert_eq!(
            f.wallet().try_freeze(&stranger),
            Err(Ok(SmartWalletError::NotGuardian))
        );
        // The wallet's own address is not a guardian either.
        assert_eq!(
            f.wallet().try_freeze(&f.wallet_addr),
            Err(Ok(SmartWalletError::NotGuardian))
        );
        f.env.set_auths(&[]);
        assert!(!f.wallet().is_frozen());

        // Naming the guardian without its authorization is not enough.
        assert!(f.wallet().try_freeze(&guardian).is_err());
        assert!(!f.wallet().is_frozen());
    }

    #[test]
    fn test_guardian_can_be_cleared() {
        let f = Fixture::new();
        let guardian = f.set_guardian();
        let mut none: Vec<Val> = Vec::new(&f.env);
        none.push_back(Option::<Address>::None.into_val(&f.env));
        let sig = f.sign(&f.owner_sk, &f.wallet_addr, "set_guardian", &none);
        f.wallet().set_guardian(&f.owner, &sig, &None);
        assert_eq!(f.wallet().get_guardian(), None);

        f.env.mock_all_auths();
        assert_eq!(
            f.wallet().try_freeze(&guardian),
            Err(Ok(SmartWalletError::NotGuardian))
        );
    }

    #[test]
    fn test_signer_freeze_and_unfreeze() {
        let f = Fixture::new();
        f.owner_freezes();
        assert!(f.wallet().is_frozen());
        // Freezing again is harmless.
        f.owner_freezes();
        assert!(f.wallet().is_frozen());
        assert_eq!(
            f.send(&f.owner_sk, &f.owner, 1),
            Err(SmartWalletError::WalletFrozen)
        );

        f.owner_unfreezes();
        assert!(!f.wallet().is_frozen());
        // Unfreezing a wallet that is not frozen is harmless too.
        f.owner_unfreezes();
        assert_eq!(f.send(&f.owner_sk, &f.owner, 1), Ok(()));

        // A freeze signature does not unfreeze, and somebody else's signature does nothing.
        f.owner_freezes();
        let sig = f.empty_sig(&f.owner_sk, "freeze");
        assert!(f.wallet().try_unfreeze(&f.owner, &sig).is_err());
        let (outsider_sk, outsider) = generate_ed25519_pair(&f.env, [99u8; 32]);
        let sig = f.empty_sig(&outsider_sk, "unfreeze");
        assert_eq!(
            f.wallet().try_unfreeze(&outsider, &sig),
            Err(Ok(SmartWalletError::SignerNotFound))
        );
        assert!(f.wallet().try_unfreeze(&f.owner, &sig).is_err());
        assert!(f.wallet().is_frozen());
    }

    #[test]
    fn test_freeze_does_not_reset_the_spend_window() {
        let f = Fixture::new();
        let (sk, signer) = f.add_capped(51, 100);
        assert_eq!(f.send(&sk, &signer, 100), Ok(()));
        f.owner_freezes();
        f.advance(3_600);
        f.owner_unfreezes();
        assert_eq!(
            f.send(&sk, &signer, 1),
            Err(SmartWalletError::SpendCapExceeded)
        );
    }

    #[test]
    fn test_cap_and_spend_entries_are_persistent_and_kept_alive() {
        let f = Fixture::new();
        let (sk, signer) = f.add_capped(51, 100);
        let ttl = |key: WalletDataKey| {
            f.env.as_contract(&f.wallet_addr, || {
                f.env.storage().persistent().get_ttl(&key)
            })
        };
        // About thirty days of ledgers, from the moment the cap is written.
        assert_eq!(ttl(WalletDataKey::SpendCap(signer.clone())), 518_400);

        f.send(&sk, &signer, 10).unwrap();
        assert_eq!(ttl(WalletDataKey::DailySpend(signer.clone())), 518_400);

        // Much later, with the entries close to expiring, a transfer extends both again.
        f.env.ledger().with_mut(|l| l.sequence_number += 510_000);
        assert!(ttl(WalletDataKey::SpendCap(signer.clone())) < 17_280);
        f.advance(DAY);
        f.send(&sk, &signer, 10).unwrap();
        assert_eq!(ttl(WalletDataKey::SpendCap(signer.clone())), 518_400);
        assert_eq!(ttl(WalletDataKey::DailySpend(signer.clone())), 518_400);
    }

    #[test]
    fn test_calls_on_an_uninitialized_wallet_fail() {
        let env = Env::default();
        let wallet_addr = env.register(SmartWalletContract, ());
        let w = SmartWalletContractClient::new(&env, &wallet_addr);
        let (sk, signer) = generate_ed25519_pair(&env, [41u8; 32]);
        let sig = sign_ed25519(&env, &sk, &Bytes::from_slice(&env, b"x"));
        let token = Address::generate(&env);

        assert_eq!(
            w.try_transfer(&signer, &sig, &token, &token, &1),
            Err(Ok(SmartWalletError::NotInitialized))
        );
        assert_eq!(
            w.try_freeze_signed(&signer, &sig),
            Err(Ok(SmartWalletError::NotInitialized))
        );
        env.mock_all_auths();
        assert_eq!(
            w.try_freeze(&token),
            Err(Ok(SmartWalletError::NotInitialized))
        );
        assert!(!w.is_frozen());
    }
}

// --- #1092: instance and persistent storage TTLs are extended on writes ---

mod storage_ttl {
    use super::*;
    use crate::factory::FactoryDataKey;
    use crate::wallet::{
        INSTANCE_BUMP_AMOUNT, INSTANCE_LIFETIME_THRESHOLD, PERSISTENT_BUMP_AMOUNT,
        PERSISTENT_LIFETIME_THRESHOLD,
    };
    use soroban_sdk::testutils::{
        storage::{Instance as _, Persistent as _},
        Ledger as _,
    };

    fn instance_ttl(env: &Env, contract: &Address) -> u32 {
        env.as_contract(contract, || env.storage().instance().get_ttl())
    }

    fn advance_ledgers(env: &Env, ledgers: u32) {
        env.ledger().with_mut(|l| l.sequence_number += ledgers);
    }

    /// Let the instance run down until less than the threshold is left.
    fn run_down_below_threshold(env: &Env, contract: &Address) {
        let ttl = instance_ttl(env, contract);
        advance_ledgers(env, ttl - INSTANCE_LIFETIME_THRESHOLD + 1);
        assert!(instance_ttl(env, contract) < INSTANCE_LIFETIME_THRESHOLD);
    }

    fn new_wallet(env: &Env) -> (Address, Ed25519SigningKey, SignerKey) {
        let wallet_addr = env.register(SmartWalletContract, ());
        let (sk, signer) = generate_ed25519_pair(env, [61u8; 32]);
        SmartWalletContractClient::new(env, &wallet_addr).init(&signer);
        (wallet_addr, sk, signer)
    }

    #[test]
    fn test_thresholds_are_about_a_day_and_bumps_about_thirty() {
        // 5-second ledgers: 17,280 a day.
        assert_eq!(INSTANCE_LIFETIME_THRESHOLD, 17_280);
        assert_eq!(INSTANCE_BUMP_AMOUNT, 30 * 17_280);
        assert_eq!(PERSISTENT_LIFETIME_THRESHOLD, 17_280);
        assert_eq!(PERSISTENT_BUMP_AMOUNT, 30 * 17_280);
    }

    #[test]
    fn test_init_extends_the_instance_ttl() {
        let env = Env::default();
        let (wallet_addr, _, _) = new_wallet(&env);
        let ttl = instance_ttl(&env, &wallet_addr);
        assert!(ttl > INSTANCE_LIFETIME_THRESHOLD);
        assert_eq!(ttl, INSTANCE_BUMP_AMOUNT);
    }

    #[test]
    fn test_add_signer_extends_the_instance_ttl() {
        let env = Env::default();
        env.mock_all_auths();
        let (wallet_addr, _, _) = new_wallet(&env);
        let wallet = SmartWalletContractClient::new(&env, &wallet_addr);
        run_down_below_threshold(&env, &wallet_addr);

        let (_, second) = generate_ed25519_pair(&env, [62u8; 32]);
        wallet.add_signer(&second);

        assert!(instance_ttl(&env, &wallet_addr) > INSTANCE_LIFETIME_THRESHOLD);
        assert_eq!(instance_ttl(&env, &wallet_addr), INSTANCE_BUMP_AMOUNT);
        assert_eq!(wallet.get_signers().len(), 2);
    }

    #[test]
    fn test_remove_signer_extends_the_instance_ttl() {
        let env = Env::default();
        env.mock_all_auths();
        let (wallet_addr, _, _) = new_wallet(&env);
        let wallet = SmartWalletContractClient::new(&env, &wallet_addr);
        let (_, second) = generate_ed25519_pair(&env, [62u8; 32]);
        wallet.add_signer(&second);
        run_down_below_threshold(&env, &wallet_addr);

        wallet.remove_signer(&second);

        assert!(instance_ttl(&env, &wallet_addr) > INSTANCE_LIFETIME_THRESHOLD);
        assert_eq!(instance_ttl(&env, &wallet_addr), INSTANCE_BUMP_AMOUNT);
    }

    #[test]
    fn test_execute_extends_the_instance_ttl() {
        let env = Env::default();
        env.mock_all_auths();
        let (wallet_addr, sk, signer) = new_wallet(&env);
        let wallet = SmartWalletContractClient::new(&env, &wallet_addr);
        let target_id = env.register(MockTargetContract, ());
        run_down_below_threshold(&env, &wallet_addr);

        let fn_name = Symbol::new(&env, "increment");
        let mut args: Vec<Val> = Vec::new(&env);
        args.push_back(wallet_addr.clone().into_val(&env));
        args.push_back(1u32.into_val(&env));
        let payload = build_execution_payload(&env, &wallet_addr, &target_id, &fn_name, &args, 0);
        wallet.execute(
            &target_id,
            &fn_name,
            &args,
            &signer,
            &sign_ed25519(&env, &sk, &payload),
        );

        // The nonce write is what keeps a wallet that only ever transacts alive.
        assert_eq!(wallet.get_nonce(), 1);
        assert_eq!(instance_ttl(&env, &wallet_addr), INSTANCE_BUMP_AMOUNT);
    }

    #[test]
    fn test_a_write_above_the_threshold_leaves_the_ttl_alone() {
        let env = Env::default();
        env.mock_all_auths();
        let (wallet_addr, _, _) = new_wallet(&env);
        let wallet = SmartWalletContractClient::new(&env, &wallet_addr);
        advance_ledgers(&env, 1_000);

        let (_, second) = generate_ed25519_pair(&env, [62u8; 32]);
        wallet.add_signer(&second);

        // Still far above the threshold, so nothing is paid for.
        assert_eq!(
            instance_ttl(&env, &wallet_addr),
            INSTANCE_BUMP_AMOUNT - 1_000
        );
        assert!(instance_ttl(&env, &wallet_addr) > INSTANCE_LIFETIME_THRESHOLD);
    }

    #[test]
    fn test_reads_do_not_extend_the_ttl() {
        let env = Env::default();
        let (wallet_addr, _, _) = new_wallet(&env);
        let wallet = SmartWalletContractClient::new(&env, &wallet_addr);
        run_down_below_threshold(&env, &wallet_addr);
        let before = instance_ttl(&env, &wallet_addr);

        wallet.get_signers();
        wallet.get_nonce();

        assert_eq!(instance_ttl(&env, &wallet_addr), before);
    }

    #[test]
    fn test_a_wallet_in_use_stays_alive_past_its_first_lifetime() {
        let env = Env::default();
        env.mock_all_auths();
        let (wallet_addr, _, first) = new_wallet(&env);
        let wallet = SmartWalletContractClient::new(&env, &wallet_addr);

        // A signer update roughly every 29 days, for four periods: well past the first bump.
        for round in 0..4u8 {
            advance_ledgers(&env, INSTANCE_BUMP_AMOUNT - INSTANCE_LIFETIME_THRESHOLD + 1);
            let (_, extra) = generate_ed25519_pair(&env, [70 + round; 32]);
            wallet.add_signer(&extra);
            assert_eq!(instance_ttl(&env, &wallet_addr), INSTANCE_BUMP_AMOUNT);
        }
        let signers = wallet.get_signers();
        assert_eq!(signers.len(), 5);
        assert_eq!(signers.get(0), Some(first));
    }

    fn new_factory(env: &Env) -> (Address, SmartWalletFactoryClient<'_>) {
        let admin = Address::generate(env);
        let wasm_hash = env.deployer().upload_contract_wasm(smart_wallet_wasm::WASM);
        let factory_id = env.register(SmartWalletFactory, ());
        let factory = SmartWalletFactoryClient::new(env, &factory_id);
        factory.init_factory(&admin, &Some(wasm_hash));
        (factory_id, factory)
    }

    fn deployed_wallet_ttl(env: &Env, factory_id: &Address, salt: &BytesN<32>) -> u32 {
        env.as_contract(factory_id, || {
            env.storage()
                .persistent()
                .get_ttl(&FactoryDataKey::DeployedWallet(salt.clone()))
        })
    }

    #[test]
    fn test_factory_init_extends_the_instance_ttl() {
        let env = Env::default();
        env.mock_all_auths();
        let (factory_id, _) = new_factory(&env);
        assert_eq!(instance_ttl(&env, &factory_id), INSTANCE_BUMP_AMOUNT);
    }

    #[test]
    fn test_deploy_wallet_extends_the_persistent_record_and_both_instances() {
        let env = Env::default();
        env.mock_all_auths();
        let (factory_id, factory) = new_factory(&env);
        run_down_below_threshold(&env, &factory_id);

        let salt = BytesN::from_array(&env, &[9u8; 32]);
        let (_, signer) = generate_secp256r1_pair(&env, [12u8; 32]);
        let wallet_addr = factory.deploy_wallet(&salt, &signer);

        // The persistent record of the deployment.
        let record_ttl = deployed_wallet_ttl(&env, &factory_id, &salt);
        assert!(record_ttl > PERSISTENT_LIFETIME_THRESHOLD);
        assert_eq!(record_ttl, PERSISTENT_BUMP_AMOUNT);
        // The factory's instance, which had run down.
        assert_eq!(instance_ttl(&env, &factory_id), INSTANCE_BUMP_AMOUNT);
        // The deployed wallet's instance: this is the built wasm, not the native contract.
        assert_eq!(instance_ttl(&env, &wallet_addr), INSTANCE_BUMP_AMOUNT);
    }

    #[test]
    fn test_set_wallet_wasm_hash_extends_the_instance_ttl() {
        let env = Env::default();
        env.mock_all_auths();
        let (factory_id, factory) = new_factory(&env);
        run_down_below_threshold(&env, &factory_id);

        factory.set_wallet_wasm_hash(&BytesN::from_array(&env, &[3u8; 32]));

        assert_eq!(instance_ttl(&env, &factory_id), INSTANCE_BUMP_AMOUNT);
    }

    #[test]
    fn test_deployment_record_outlives_the_default_persistent_ttl() {
        let env = Env::default();
        env.mock_all_auths();
        let (factory_id, factory) = new_factory(&env);
        let salt = BytesN::from_array(&env, &[9u8; 32]);
        let (_, signer) = generate_secp256r1_pair(&env, [12u8; 32]);
        let wallet_addr = factory.deploy_wallet(&salt, &signer);

        // Without an extension a new persistent entry lives for the network minimum, a few
        // thousand ledgers. Twenty days later the record and both contracts are still there.
        advance_ledgers(&env, 20 * 17_280);
        assert!(deployed_wallet_ttl(&env, &factory_id, &salt) > PERSISTENT_LIFETIME_THRESHOLD);
        assert_eq!(factory.get_wallet(&salt), Some(wallet_addr.clone()));
        assert_eq!(
            factory.try_deploy_wallet(&salt, &signer),
            Err(Ok(SmartWalletError::WalletAlreadyDeployed))
        );
        let wallet = SmartWalletContractClient::new(&env, &wallet_addr);
        assert_eq!(wallet.get_signers().len(), 1);
    }
}
