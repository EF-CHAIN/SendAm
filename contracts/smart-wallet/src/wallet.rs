use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token::TokenClient,
    xdr::ToXdr, Address, Bytes, BytesN, Env, IntoVal, Symbol, Val, Vec,
};

/// Length of a spend window: 24 hours, in ledger seconds.
pub const SPEND_WINDOW_SECS: u64 = 86_400;

// Spend caps and spend records live in persistent storage, one entry per signer. They are
// extended on every write so a cap cannot lapse by being archived: a restricted signer whose
// cap entry disappeared would read as unrestricted.
const PERSISTENT_TTL_THRESHOLD: u32 = 17_280; // about one day of ledgers
const PERSISTENT_TTL_EXTEND_TO: u32 = 518_400; // about thirty days

/// When an entry's remaining TTL falls below this many ledgers (about one day), the next write
/// extends it.
pub const INSTANCE_LIFETIME_THRESHOLD: u32 = 17_280;
/// What the instance TTL is extended to: about thirty days of ledgers.
pub const INSTANCE_BUMP_AMOUNT: u32 = 518_400;
/// The same pair for persistent entries.
pub const PERSISTENT_LIFETIME_THRESHOLD: u32 = 17_280;
pub const PERSISTENT_BUMP_AMOUNT: u32 = 518_400;

/// Keep the contract instance, and with it the signer set and the nonce, from being archived.
/// Called on every write: a wallet in use never runs out, and one that sat idle is extended
/// by the first call that changes it.
pub fn bump_instance_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum SmartWalletError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    InvalidKeyLength = 3,
    SignerAlreadyExists = 4,
    SignerNotFound = 5,
    CannotRemoveLastSigner = 6,
    InvalidSignature = 7,
    InvalidNonce = 8,
    Unauthorized = 9,
    WalletAlreadyDeployed = 10,
    /// The wallet is frozen: nothing leaves it until an unrestricted signer unfreezes it.
    WalletFrozen = 11,
    /// The signer has a spend cap, so it may only use `transfer`, within that cap.
    SignerRestricted = 12,
    /// The transfer would take the signer past its cap for the current 24h window.
    SpendCapExceeded = 13,
    /// Amounts and caps must be greater than zero.
    InvalidAmount = 14,
    /// The caller is not the wallet's guardian.
    NotGuardian = 15,
    /// The change would leave no signer with full authority over the wallet.
    LastUnrestrictedSigner = 16,
    /// The signer's cap is for a different token.
    TokenNotAllowed = 17,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SignerKey {
    /// Ed25519 32-byte public key.
    Ed25519(BytesN<32>),
    /// NIST P-256 (secp256r1) 65-byte uncompressed SEC1 public key (`0x04 || X || Y`) used by WebAuthn passkeys.
    Secp256r1(BytesN<65>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SignaturePayload {
    /// Raw Ed25519 64-byte signature over the message digest.
    Ed25519(BytesN<64>),
    /// Raw secp256r1 64-byte `(r || s)` compact signature over the message digest.
    Secp256r1(BytesN<64>),
    /// Full WebAuthn assertion payload (`authenticator_data`, `client_data_json`, 64-byte `(r || s)` signature).
    /// Verifies `SHA256(authenticator_data || SHA256(client_data_json))` with the secp256r1 public key.
    WebAuthn(WebAuthnSignature),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WebAuthnSignature {
    pub authenticator_data: Bytes,
    pub client_data_json: Bytes,
    pub signature: BytesN<64>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SignedInvocation {
    pub target: Address,
    pub function: Symbol,
    pub args: Vec<Val>,
    pub nonce: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WalletDataKey {
    Initialized,
    Signers,
    Nonce,
    /// Set while the wallet is frozen.
    Frozen,
    /// An address that may freeze the wallet, and nothing else.
    Guardian,
    /// A signer's spend cap (persistent). Its presence is what makes a signer restricted.
    SpendCap(SignerKey),
    /// What a capped signer has spent in its current window (persistent).
    DailySpend(SignerKey),
}

/// A limit on what one signer may send: at most `daily_cap` of `token` per 24h window.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SpendCapConfig {
    pub token: Address,
    pub daily_cap: i128,
}

/// What a capped signer has spent since `window_start`. The window opens with the first
/// transfer and lasts `SPEND_WINDOW_SECS`; the first transfer after it ends opens a new one.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DailySpend {
    pub window_start: u64,
    pub spent: i128,
}

#[contractevent(topics = ["wallet", "init"])]
pub struct WalletInitializedEvent {
    pub signer: SignerKey,
}

#[contractevent(topics = ["wallet", "add_key"])]
pub struct SignerAddedEvent {
    pub signer: SignerKey,
}

#[contractevent(topics = ["wallet", "rm_key"])]
pub struct SignerRemovedEvent {
    pub signer: SignerKey,
}

#[contractevent(topics = ["wallet", "freeze"])]
pub struct WalletFrozenEvent {
    /// True when the guardian froze the wallet, false when one of its signers did.
    pub by_guardian: bool,
}

#[contractevent(topics = ["wallet", "unfreeze"])]
pub struct WalletUnfrozenEvent {
    pub at: u64,
}

#[contractevent(topics = ["wallet", "guardian"])]
pub struct GuardianSetEvent {
    pub guardian: Option<Address>,
}

#[contractevent(topics = ["wallet", "cap_set"])]
pub struct SpendCapSetEvent {
    pub signer: SignerKey,
    pub token: Address,
    pub daily_cap: i128,
}

#[contractevent(topics = ["wallet", "cap_rm"])]
pub struct SpendCapRemovedEvent {
    pub signer: SignerKey,
}

#[contractevent(topics = ["wallet", "transfer"])]
pub struct WalletTransferEvent {
    pub token: Address,
    pub to: Address,
    pub amount: i128,
    pub nonce: u64,
}

#[contractevent(topics = ["wallet", "exec"])]
pub struct WalletExecutedEvent {
    pub target: Address,
    pub function: Symbol,
    pub nonce: u64,
}

pub fn validate_signer_key(signer: &SignerKey) -> Result<(), SmartWalletError> {
    match signer {
        SignerKey::Ed25519(_) => Ok(()),
        SignerKey::Secp256r1(pk) => {
            // Uncompressed SEC1 point must start with 0x04
            if pk.get(0) != Some(0x04) {
                return Err(SmartWalletError::InvalidKeyLength);
            }
            Ok(())
        }
    }
}

pub fn verify_signer_signature(
    env: &Env,
    signer: &SignerKey,
    payload: &Bytes,
    signature: &SignaturePayload,
) -> Result<(), SmartWalletError> {
    match (signer, signature) {
        (SignerKey::Ed25519(public_key), SignaturePayload::Ed25519(sig)) => {
            env.crypto().ed25519_verify(public_key, payload, sig);
            Ok(())
        }
        (SignerKey::Secp256r1(public_key), SignaturePayload::Secp256r1(sig)) => {
            let digest = env.crypto().sha256(payload);
            env.crypto().secp256r1_verify(public_key, &digest, sig);
            Ok(())
        }
        (SignerKey::Secp256r1(public_key), SignaturePayload::WebAuthn(webauthn)) => {
            // Authenticator data must be at least 37 bytes per WebAuthn specification
            if webauthn.authenticator_data.len() < 37 {
                return Err(SmartWalletError::InvalidSignature);
            }
            // Verify user presence (UP) bit (bit 0 of flags byte at index 32)
            let flags = webauthn
                .authenticator_data
                .get(32)
                .ok_or(SmartWalletError::InvalidSignature)?;
            if (flags & 0x01) == 0 {
                return Err(SmartWalletError::InvalidSignature);
            }

            // Ensure the challenge or payload binding is present in client_data_json
            let expected_challenge_hash: Bytes = env.crypto().sha256(payload).to_bytes().into();
            if !contains_subslice(&webauthn.client_data_json, &expected_challenge_hash)
                && !contains_subslice(&webauthn.client_data_json, payload)
            {
                return Err(SmartWalletError::InvalidSignature);
            }

            let client_data_hash: Bytes = env
                .crypto()
                .sha256(&webauthn.client_data_json)
                .to_bytes()
                .into();
            let mut signed_data = webauthn.authenticator_data.clone();
            signed_data.append(&client_data_hash);
            let message_digest = env.crypto().sha256(&signed_data);

            env.crypto()
                .secp256r1_verify(public_key, &message_digest, &webauthn.signature);
            Ok(())
        }
        _ => Err(SmartWalletError::InvalidSignature),
    }
}

fn contains_subslice(haystack: &Bytes, needle: &Bytes) -> bool {
    let h_len = haystack.len();
    let n_len = needle.len();
    if n_len == 0 || n_len > h_len {
        return false;
    }
    for start in 0..=(h_len - n_len) {
        let mut matched = true;
        for i in 0..n_len {
            if haystack.get(start + i) != needle.get(i) {
                matched = false;
                break;
            }
        }
        if matched {
            return true;
        }
    }
    false
}

pub fn build_execution_payload(
    env: &Env,
    wallet_address: &Address,
    target: &Address,
    function: &Symbol,
    args: &Vec<Val>,
    nonce: u64,
) -> Bytes {
    let invocation = (
        wallet_address.clone(),
        target.clone(),
        function.clone(),
        args.clone(),
        nonce,
    );
    let val: Val = invocation.into_val(env);
    val.to_xdr(env)
}

#[contract]
pub struct SmartWalletContract;

#[contractimpl]
impl SmartWalletContract {
    /// Initialize the smart wallet account with an initial verification key (secp256r1 or ed25519).
    pub fn init(env: Env, initial_signer: SignerKey) -> Result<(), SmartWalletError> {
        if env.storage().instance().has(&WalletDataKey::Initialized) {
            return Err(SmartWalletError::AlreadyInitialized);
        }
        validate_signer_key(&initial_signer)?;

        let mut signers = Vec::new(&env);
        signers.push_back(initial_signer.clone());

        env.storage()
            .instance()
            .set(&WalletDataKey::Initialized, &true);
        env.storage()
            .instance()
            .set(&WalletDataKey::Signers, &signers);
        env.storage().instance().set(&WalletDataKey::Nonce, &0u64);
        bump_instance_ttl(&env);

        WalletInitializedEvent {
            signer: initial_signer,
        }
        .publish(&env);
        Ok(())
    }

    /// Add an additional verification key (e.g. backup device passkey or recovery ed25519 signer).
    /// Must be authorized by an existing signer via `execute` or `require_auth` on the wallet contract itself.
    pub fn add_signer(env: Env, signer: SignerKey) -> Result<(), SmartWalletError> {
        Self::require_initialized(&env)?;
        env.current_contract_address().require_auth();
        validate_signer_key(&signer)?;

        let mut signers: Vec<SignerKey> = env
            .storage()
            .instance()
            .get(&WalletDataKey::Signers)
            .unwrap_or_else(|| Vec::new(&env));

        if signers.contains(&signer) {
            return Err(SmartWalletError::SignerAlreadyExists);
        }

        signers.push_back(signer.clone());
        env.storage()
            .instance()
            .set(&WalletDataKey::Signers, &signers);

        bump_instance_ttl(&env);

        SignerAddedEvent { signer }.publish(&env);
        Ok(())
    }

    /// Remove a verification key. Cannot remove the last remaining signer.
    pub fn remove_signer(env: Env, signer: SignerKey) -> Result<(), SmartWalletError> {
        Self::require_initialized(&env)?;
        env.current_contract_address().require_auth();

        let signers: Vec<SignerKey> = env
            .storage()
            .instance()
            .get(&WalletDataKey::Signers)
            .unwrap_or_else(|| Vec::new(&env));

        if signers.len() <= 1 {
            return Err(SmartWalletError::CannotRemoveLastSigner);
        }

        let mut updated = Vec::new(&env);
        let mut found = false;
        for s in signers.iter() {
            if s == signer {
                found = true;
            } else {
                updated.push_back(s);
            }
        }

        if !found {
            return Err(SmartWalletError::SignerNotFound);
        }
        // Removing the last signer with full authority would leave only capped signers,
        // and nobody able to change a cap, add a signer or unfreeze.
        if Self::unrestricted_count(&env, &updated) == 0 {
            return Err(SmartWalletError::LastUnrestrictedSigner);
        }
        Self::clear_spend_state(&env, &signer);

        env.storage()
            .instance()
            .set(&WalletDataKey::Signers, &updated);

        bump_instance_ttl(&env);

        SignerRemovedEvent { signer }.publish(&env);
        Ok(())
    }

    /// Return all registered verification keys for this smart wallet.
    pub fn get_signers(env: Env) -> Result<Vec<SignerKey>, SmartWalletError> {
        Self::require_initialized(&env)?;
        Ok(env
            .storage()
            .instance()
            .get(&WalletDataKey::Signers)
            .unwrap_or_else(|| Vec::new(&env)))
    }

    /// Return the current replay-protection nonce.
    pub fn get_nonce(env: Env) -> Result<u64, SmartWalletError> {
        Self::require_initialized(&env)?;
        Ok(env
            .storage()
            .instance()
            .get(&WalletDataKey::Nonce)
            .unwrap_or(0u64))
    }

    /// Verify a signature against a registered signer key and arbitrary message payload.
    pub fn verify_signature(
        env: Env,
        signer: SignerKey,
        payload: Bytes,
        signature: SignaturePayload,
    ) -> Result<bool, SmartWalletError> {
        Self::require_initialized(&env)?;
        let signers: Vec<SignerKey> = env
            .storage()
            .instance()
            .get(&WalletDataKey::Signers)
            .unwrap_or_else(|| Vec::new(&env));

        if !signers.contains(&signer) {
            return Err(SmartWalletError::SignerNotFound);
        }

        verify_signer_signature(&env, &signer, &payload, &signature)?;
        Ok(true)
    }

    /// Execute a transaction call on a target contract after verifying the passkey/ed25519 signature
    /// and advancing the wallet's replay-protection nonce.
    pub fn execute(
        env: Env,
        target: Address,
        function: Symbol,
        args: Vec<Val>,
        signer: SignerKey,
        signature: SignaturePayload,
    ) -> Result<Val, SmartWalletError> {
        Self::require_initialized(&env)?;

        let signers: Vec<SignerKey> = env
            .storage()
            .instance()
            .get(&WalletDataKey::Signers)
            .unwrap_or_else(|| Vec::new(&env));

        if !signers.contains(&signer) {
            return Err(SmartWalletError::SignerNotFound);
        }
        // A capped signer has one way to move value, `transfer`, where the cap is enforced.
        // A generic call could reach a token, a swap or this wallet's own settings, and no
        // cap could be checked against it.
        if Self::spend_cap_of(&env, &signer).is_some() {
            return Err(SmartWalletError::SignerRestricted);
        }
        if Self::frozen(&env) {
            return Err(SmartWalletError::WalletFrozen);
        }

        let current_nonce: u64 = env
            .storage()
            .instance()
            .get(&WalletDataKey::Nonce)
            .unwrap_or(0u64);

        let payload = Self::execution_payload(
            env.clone(),
            target.clone(),
            function.clone(),
            args.clone(),
            current_nonce,
        );

        verify_signer_signature(&env, &signer, &payload, &signature)?;

        let next_nonce = current_nonce + 1;
        env.storage()
            .instance()
            .set(&WalletDataKey::Nonce, &next_nonce);
        bump_instance_ttl(&env);

        let result: Val = env.invoke_contract(&target, &function, args);

        WalletExecutedEvent {
            target,
            function,
            nonce: current_nonce,
        }
        .publish(&env);

        Ok(result)
    }

    /// Send `amount` of `token` from the wallet to `to`, authorized by one signer's signature.
    ///
    /// This is the path spend caps are enforced on. The signer signs the same payload it would
    /// sign for `execute(token, "transfer", [wallet, to, amount])`, at the current nonce.
    ///
    /// Everything that can refuse the transfer happens before the token is called: the freeze
    /// check, the signature, the nonce, and the cap. The token then sees the wallet contract as
    /// the direct caller of `transfer`, which is what authorizes spending the wallet's balance.
    pub fn transfer(
        env: Env,
        signer: SignerKey,
        signature: SignaturePayload,
        token: Address,
        to: Address,
        amount: i128,
    ) -> Result<(), SmartWalletError> {
        Self::require_initialized(&env)?;
        if Self::frozen(&env) {
            return Err(SmartWalletError::WalletFrozen);
        }
        if amount <= 0 {
            return Err(SmartWalletError::InvalidAmount);
        }

        let signers: Vec<SignerKey> = env
            .storage()
            .instance()
            .get(&WalletDataKey::Signers)
            .unwrap_or_else(|| Vec::new(&env));
        if !signers.contains(&signer) {
            return Err(SmartWalletError::SignerNotFound);
        }

        let wallet = env.current_contract_address();
        let current_nonce: u64 = env
            .storage()
            .instance()
            .get(&WalletDataKey::Nonce)
            .unwrap_or(0u64);

        let function = Symbol::new(&env, "transfer");
        let mut args: Vec<Val> = Vec::new(&env);
        args.push_back(wallet.clone().into_val(&env));
        args.push_back(to.clone().into_val(&env));
        args.push_back(amount.into_val(&env));
        let payload =
            build_execution_payload(&env, &wallet, &token, &function, &args, current_nonce);
        verify_signer_signature(&env, &signer, &payload, &signature)?;

        env.storage()
            .instance()
            .set(&WalletDataKey::Nonce, &(current_nonce + 1));
        bump_instance_ttl(&env);

        // The cap is charged before the money moves. If the token call fails, the whole
        // invocation reverts and the charge with it.
        if let Some(cap) = Self::spend_cap_of(&env, &signer) {
            if cap.token != token {
                return Err(SmartWalletError::TokenNotAllowed);
            }
            let now = env.ledger().timestamp();
            let mut spend = Self::current_spend(&env, &signer, now);
            let spent = spend
                .spent
                .checked_add(amount)
                .ok_or(SmartWalletError::SpendCapExceeded)?;
            if spent > cap.daily_cap {
                return Err(SmartWalletError::SpendCapExceeded);
            }
            spend.spent = spent;
            let key = WalletDataKey::DailySpend(signer.clone());
            env.storage().persistent().set(&key, &spend);
            env.storage().persistent().extend_ttl(
                &key,
                PERSISTENT_TTL_THRESHOLD,
                PERSISTENT_TTL_EXTEND_TO,
            );
            // The cap is what makes this signer restricted, so it must outlive the spend record.
            env.storage().persistent().extend_ttl(
                &WalletDataKey::SpendCap(signer.clone()),
                PERSISTENT_TTL_THRESHOLD,
                PERSISTENT_TTL_EXTEND_TO,
            );
        }

        TokenClient::new(&env, &token).transfer(&wallet, &to, &amount);

        WalletTransferEvent {
            token,
            to,
            amount,
            nonce: current_nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Add a signer that is capped from the start: at most `daily_cap` of `token` per 24h
    /// window. This is how a session key or a device with limited trust joins the wallet; it
    /// never holds full authority, not even for one ledger.
    ///
    /// `auth_signer` must be a signer without a cap, and `signature` its signature over
    /// `(wallet, wallet, "add_capped_signer", [new_signer, token, daily_cap], nonce)`.
    pub fn add_capped_signer(
        env: Env,
        auth_signer: SignerKey,
        signature: SignaturePayload,
        new_signer: SignerKey,
        token: Address,
        daily_cap: i128,
    ) -> Result<(), SmartWalletError> {
        validate_signer_key(&new_signer)?;
        if daily_cap <= 0 {
            return Err(SmartWalletError::InvalidAmount);
        }
        let mut args: Vec<Val> = Vec::new(&env);
        args.push_back(new_signer.clone().into_val(&env));
        args.push_back(token.clone().into_val(&env));
        args.push_back(daily_cap.into_val(&env));
        let mut signers =
            Self::authorize_admin(&env, &auth_signer, &signature, "add_capped_signer", args)?;
        if signers.contains(&new_signer) {
            return Err(SmartWalletError::SignerAlreadyExists);
        }

        // The cap is stored before the signer is listed.
        Self::store_spend_cap(&env, &new_signer, &token, daily_cap);
        env.storage()
            .persistent()
            .remove(&WalletDataKey::DailySpend(new_signer.clone()));
        signers.push_back(new_signer.clone());
        env.storage()
            .instance()
            .set(&WalletDataKey::Signers, &signers);

        SignerAddedEvent {
            signer: new_signer.clone(),
        }
        .publish(&env);
        SpendCapSetEvent {
            signer: new_signer,
            token,
            daily_cap,
        }
        .publish(&env);
        Ok(())
    }

    /// Cap what an existing `signer` may send, or change its cap: at most `daily_cap` of
    /// `token` per 24h window.
    ///
    /// A signer with a cap is restricted: it can only use `transfer`, only for that token and
    /// only within the cap. It cannot use `execute` or sign any of the wallet's settings, so
    /// it cannot raise its own cap, add a signer or unfreeze. At least one signer must stay
    /// without a cap. Changing a cap keeps what was already spent in the current window, so
    /// lowering it takes effect at once.
    ///
    /// Signed by an uncapped signer over
    /// `(wallet, wallet, "set_spend_cap", [signer, token, daily_cap], nonce)`.
    pub fn set_spend_cap(
        env: Env,
        auth_signer: SignerKey,
        signature: SignaturePayload,
        signer: SignerKey,
        token: Address,
        daily_cap: i128,
    ) -> Result<(), SmartWalletError> {
        if daily_cap <= 0 {
            return Err(SmartWalletError::InvalidAmount);
        }
        let mut args: Vec<Val> = Vec::new(&env);
        args.push_back(signer.clone().into_val(&env));
        args.push_back(token.clone().into_val(&env));
        args.push_back(daily_cap.into_val(&env));
        let signers = Self::authorize_admin(&env, &auth_signer, &signature, "set_spend_cap", args)?;
        if !signers.contains(&signer) {
            return Err(SmartWalletError::SignerNotFound);
        }
        if Self::spend_cap_of(&env, &signer).is_none()
            && Self::unrestricted_count(&env, &signers) <= 1
        {
            return Err(SmartWalletError::LastUnrestrictedSigner);
        }

        Self::store_spend_cap(&env, &signer, &token, daily_cap);
        SpendCapSetEvent {
            signer,
            token,
            daily_cap,
        }
        .publish(&env);
        Ok(())
    }

    /// Lift `signer`'s cap, giving it full authority. Signed by an uncapped signer over
    /// `(wallet, wallet, "remove_spend_cap", [signer], nonce)`.
    pub fn remove_spend_cap(
        env: Env,
        auth_signer: SignerKey,
        signature: SignaturePayload,
        signer: SignerKey,
    ) -> Result<(), SmartWalletError> {
        let mut args: Vec<Val> = Vec::new(&env);
        args.push_back(signer.clone().into_val(&env));
        Self::authorize_admin(&env, &auth_signer, &signature, "remove_spend_cap", args)?;
        if Self::spend_cap_of(&env, &signer).is_none() {
            return Err(SmartWalletError::SignerNotFound);
        }
        Self::clear_spend_state(&env, &signer);
        SpendCapRemovedEvent { signer }.publish(&env);
        Ok(())
    }

    /// The cap on `signer`, if it has one.
    pub fn get_spend_cap(env: Env, signer: SignerKey) -> Option<SpendCapConfig> {
        Self::spend_cap_of(&env, &signer)
    }

    /// What `signer` has spent in its current window. A window that has ended reads as empty.
    pub fn get_daily_spend(env: Env, signer: SignerKey) -> DailySpend {
        let now = env.ledger().timestamp();
        Self::current_spend(&env, &signer, now)
    }

    /// How much `signer` may still send in its current window, or `None` when it has no cap.
    pub fn get_remaining_allowance(env: Env, signer: SignerKey) -> Option<i128> {
        let cap = Self::spend_cap_of(&env, &signer)?;
        let now = env.ledger().timestamp();
        let spent = Self::current_spend(&env, &signer, now).spent;
        Some(if spent >= cap.daily_cap {
            0
        } else {
            cap.daily_cap - spent
        })
    }

    /// Name the address that may freeze the wallet, or clear it with `None`. A guardian can
    /// freeze and nothing else: it cannot unfreeze, spend or change signers. Signed by an
    /// uncapped signer over `(wallet, wallet, "set_guardian", [guardian], nonce)`.
    pub fn set_guardian(
        env: Env,
        auth_signer: SignerKey,
        signature: SignaturePayload,
        guardian: Option<Address>,
    ) -> Result<(), SmartWalletError> {
        let mut args: Vec<Val> = Vec::new(&env);
        args.push_back(guardian.clone().into_val(&env));
        Self::authorize_admin(&env, &auth_signer, &signature, "set_guardian", args)?;
        match &guardian {
            Some(address) => env
                .storage()
                .instance()
                .set(&WalletDataKey::Guardian, address),
            None => env.storage().instance().remove(&WalletDataKey::Guardian),
        }
        GuardianSetEvent { guardian }.publish(&env);
        Ok(())
    }

    /// The wallet's guardian, if it has one.
    pub fn get_guardian(env: Env) -> Option<Address> {
        env.storage().instance().get(&WalletDataKey::Guardian)
    }

    /// Stop everything leaving the wallet, at once. Called by the guardian, which must
    /// authorize the call. While frozen, `transfer` and `execute` are refused for every
    /// signer. Freezing a frozen wallet does nothing.
    pub fn freeze(env: Env, guardian: Address) -> Result<(), SmartWalletError> {
        Self::require_initialized(&env)?;
        guardian.require_auth();
        if Self::get_guardian(env.clone()).as_ref() != Some(&guardian) {
            return Err(SmartWalletError::NotGuardian);
        }
        Self::set_frozen(&env, true);
        Ok(())
    }

    /// Freeze the wallet with a signer's signature instead of the guardian's: an uncapped
    /// signer signs `(wallet, wallet, "freeze", [], nonce)`.
    pub fn freeze_signed(
        env: Env,
        auth_signer: SignerKey,
        signature: SignaturePayload,
    ) -> Result<(), SmartWalletError> {
        Self::authorize_admin(&env, &auth_signer, &signature, "freeze", Vec::new(&env))?;
        Self::set_frozen(&env, false);
        Ok(())
    }

    /// Lift the freeze. Only an uncapped signer can: the guardian that can stop the wallet
    /// cannot start it again. Signed over `(wallet, wallet, "unfreeze", [], nonce)`.
    pub fn unfreeze(
        env: Env,
        auth_signer: SignerKey,
        signature: SignaturePayload,
    ) -> Result<(), SmartWalletError> {
        Self::authorize_admin(&env, &auth_signer, &signature, "unfreeze", Vec::new(&env))?;
        if Self::frozen(&env) {
            env.storage().instance().remove(&WalletDataKey::Frozen);
            WalletUnfrozenEvent {
                at: env.ledger().timestamp(),
            }
            .publish(&env);
        }
        Ok(())
    }

    /// Whether the wallet is frozen.
    pub fn is_frozen(env: Env) -> bool {
        Self::frozen(&env)
    }

    /// Compute the canonical message payload bytes that a signer must sign to authorize `execute`.
    pub fn execution_payload(
        env: Env,
        target: Address,
        function: Symbol,
        args: Vec<Val>,
        nonce: u64,
    ) -> Bytes {
        let wallet_addr = env.current_contract_address();
        build_execution_payload(&env, &wallet_addr, &target, &function, &args, nonce)
    }

    /// Check that a signer with full authority signed this admin call, and use up the nonce.
    ///
    /// The signed payload is the one `execute` would use for a call from the wallet to itself:
    /// `(wallet, wallet, function, args, nonce)`. A contract cannot call itself, so `execute`
    /// cannot reach the wallet's own settings; these entry points verify the signature
    /// directly instead. Returns the wallet's signers.
    fn authorize_admin(
        env: &Env,
        auth_signer: &SignerKey,
        signature: &SignaturePayload,
        function: &str,
        args: Vec<Val>,
    ) -> Result<Vec<SignerKey>, SmartWalletError> {
        Self::require_initialized(env)?;
        let signers: Vec<SignerKey> = env
            .storage()
            .instance()
            .get(&WalletDataKey::Signers)
            .unwrap_or_else(|| Vec::new(env));
        if !signers.contains(auth_signer) {
            return Err(SmartWalletError::SignerNotFound);
        }
        if Self::spend_cap_of(env, auth_signer).is_some() {
            return Err(SmartWalletError::SignerRestricted);
        }

        let wallet = env.current_contract_address();
        let nonce: u64 = env
            .storage()
            .instance()
            .get(&WalletDataKey::Nonce)
            .unwrap_or(0u64);
        let payload = build_execution_payload(
            env,
            &wallet,
            &wallet,
            &Symbol::new(env, function),
            &args,
            nonce,
        );
        verify_signer_signature(env, auth_signer, &payload, signature)?;
        env.storage()
            .instance()
            .set(&WalletDataKey::Nonce, &(nonce + 1));
        bump_instance_ttl(env);
        Ok(signers)
    }

    fn store_spend_cap(env: &Env, signer: &SignerKey, token: &Address, daily_cap: i128) {
        let key = WalletDataKey::SpendCap(signer.clone());
        env.storage().persistent().set(
            &key,
            &SpendCapConfig {
                token: token.clone(),
                daily_cap,
            },
        );
        env.storage().persistent().extend_ttl(
            &key,
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
    }

    fn set_frozen(env: &Env, by_guardian: bool) {
        if Self::frozen(env) {
            return;
        }
        env.storage().instance().set(&WalletDataKey::Frozen, &true);
        bump_instance_ttl(env);
        WalletFrozenEvent { by_guardian }.publish(env);
    }

    fn frozen(env: &Env) -> bool {
        env.storage()
            .instance()
            .get(&WalletDataKey::Frozen)
            .unwrap_or(false)
    }

    fn spend_cap_of(env: &Env, signer: &SignerKey) -> Option<SpendCapConfig> {
        env.storage()
            .persistent()
            .get(&WalletDataKey::SpendCap(signer.clone()))
    }

    /// The signer's spend in the window that contains `now`. A window that ended, or was
    /// never opened, is a new one starting at `now` with nothing spent.
    fn current_spend(env: &Env, signer: &SignerKey, now: u64) -> DailySpend {
        let stored: Option<DailySpend> = env
            .storage()
            .persistent()
            .get(&WalletDataKey::DailySpend(signer.clone()));
        match stored {
            Some(spend) if now < spend.window_start.saturating_add(SPEND_WINDOW_SECS) => spend,
            _ => DailySpend {
                window_start: now,
                spent: 0,
            },
        }
    }

    fn clear_spend_state(env: &Env, signer: &SignerKey) {
        env.storage()
            .persistent()
            .remove(&WalletDataKey::SpendCap(signer.clone()));
        env.storage()
            .persistent()
            .remove(&WalletDataKey::DailySpend(signer.clone()));
    }

    /// How many of `signers` have no spend cap, and so full authority over the wallet.
    fn unrestricted_count(env: &Env, signers: &Vec<SignerKey>) -> u32 {
        let mut count = 0;
        for signer in signers.iter() {
            if Self::spend_cap_of(env, &signer).is_none() {
                count += 1;
            }
        }
        count
    }

    fn require_initialized(env: &Env) -> Result<(), SmartWalletError> {
        if !env.storage().instance().has(&WalletDataKey::Initialized) {
            return Err(SmartWalletError::NotInitialized);
        }
        Ok(())
    }
}
