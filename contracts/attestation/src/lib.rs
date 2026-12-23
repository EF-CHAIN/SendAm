#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, Bytes, BytesN,
    Env, Vec,
};

const INSTANCE_LIFETIME_THRESHOLD: u32 = 17_280;
const INSTANCE_BUMP_AMOUNT: u32 = 518_400;
const PERSISTENT_LIFETIME_THRESHOLD: u32 = 17_280;
const PERSISTENT_BUMP_AMOUNT: u32 = 518_400;

/// The most attestations one `batch_attest` call may carry.
///
/// Each entry writes two persistent ledger entries and publishes an event, and a transaction
/// has a fixed budget for both. A bound keeps a batch well inside it, so a large onboarding
/// run fails at this check with a clear error instead of running out of budget halfway.
pub const MAX_BATCH_SIZE: u32 = 20;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AttestationError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    UnauthorizedSigner = 3,
    InvalidExpiration = 4,
    AttestationNotFound = 5,
    AlreadyRevoked = 6,
    /// `reason_code` is not one of the `RevocationReason` codes.
    InvalidReasonCode = 7,
    /// `batch_attest` was given more than `MAX_BATCH_SIZE` entries.
    BatchTooLarge = 8,
    /// `batch_attest` was given no entries.
    EmptyBatch = 9,
    /// The same identity hash appears twice in one batch.
    DuplicateInBatch = 10,
}

/// Why an attestation was revoked. The numeric code is what goes on-chain and into the audit
/// trail; codes are never reused or renumbered.
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum RevocationReason {
    /// Revoked through the older `revoke` method, which takes no reason.
    Unspecified = 0,
    /// The KYC the attestation rested on has lapsed and was not renewed.
    KycExpired = 1,
    /// The subject matched a sanctions or watch list.
    SanctionsMatch = 2,
    /// Fraud is suspected on the account or the identity.
    SuspectedFraud = 3,
    /// The account's key is believed compromised.
    AccountCompromised = 4,
    /// The subject asked for the attestation to be withdrawn.
    SubjectRequest = 5,
    /// The attestation was issued in error or to the wrong account.
    IssuedInError = 6,
    /// A regulator or court ordered it.
    RegulatoryOrder = 7,
}

impl RevocationReason {
    /// The reason for a code, or `None` for a code that names nothing.
    pub fn from_code(code: u32) -> Option<Self> {
        match code {
            0 => Some(Self::Unspecified),
            1 => Some(Self::KycExpired),
            2 => Some(Self::SanctionsMatch),
            3 => Some(Self::SuspectedFraud),
            4 => Some(Self::AccountCompromised),
            5 => Some(Self::SubjectRequest),
            6 => Some(Self::IssuedInError),
            7 => Some(Self::RegulatoryOrder),
            _ => None,
        }
    }

    pub fn code(self) -> u32 {
        self as u32
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttestationRecord {
    pub identity_hash: BytesN<32>,
    pub account: Address,
    pub issued_by: Address,
    pub issued_at: u64,
    pub expires_at: u64,
    pub revoked: bool,
}

/// The audit record of one revocation. Kept beside the attestation, not inside it, so the
/// layout of `AttestationRecord` (and every record already stored) is unchanged.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RevocationRecord {
    /// A `RevocationReason` code.
    pub reason_code: u32,
    pub revoked_by: Address,
    pub revoked_at: u64,
}

/// One attestation in a `batch_attest` call: the arguments of `attest`, without the signer.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttestationEntry {
    pub identity_hash: BytesN<32>,
    pub account: Address,
    pub expires_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum DataKey {
    Admin,
    Signer(Address),
    Attestation(BytesN<32>),
    AccountHash(Address),
    /// The `RevocationRecord` of a revoked attestation. Removed when it is attested again.
    Revocation(BytesN<32>),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SignerAdded {
    #[topic]
    pub signer: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SignerRemoved {
    #[topic]
    pub signer: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttestationIssued {
    #[topic]
    pub identity_hash: BytesN<32>,
    pub account: Address,
    pub expires_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttestationRevoked {
    #[topic]
    pub identity_hash: BytesN<32>,
    pub revoked_by: Address,
}

/// Published with every revocation, next to `AttestationRevoked`, carrying why.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RevocationReasonRecorded {
    #[topic]
    pub identity_hash: BytesN<32>,
    pub reason_code: u32,
    pub revoked_by: Address,
}

/// Published once per `batch_attest` call, after the `AttestationIssued` of each entry.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchAttested {
    #[topic]
    pub signer: Address,
    pub count: u32,
}

#[contract]
pub struct AttestationRegistryContract;

impl AttestationRegistryContract {
    fn require_admin(env: &Env) -> Result<Address, AttestationError> {
        let admin = env
            .storage()
            .instance()
            .get::<DataKey, Address>(&DataKey::Admin)
            .ok_or(AttestationError::NotInitialized)?;
        admin.require_auth();
        Ok(admin)
    }

    fn require_compliance_signer(env: &Env, signer: &Address) -> Result<(), AttestationError> {
        signer.require_auth();
        let authorized = env
            .storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::Signer(signer.clone()))
            .unwrap_or(false);
        if !authorized {
            return Err(AttestationError::UnauthorizedSigner);
        }
        Ok(())
    }

    fn record_is_active(env: &Env, record: &AttestationRecord) -> bool {
        !record.revoked && env.ledger().timestamp() < record.expires_at
    }

    /// Writes one attestation. The caller has already authorized `signer`.
    fn write_attestation(
        env: &Env,
        signer: &Address,
        identity_hash: BytesN<32>,
        account: Address,
        expires_at: u64,
    ) -> Result<AttestationRecord, AttestationError> {
        let now = env.ledger().timestamp();
        if expires_at <= now {
            return Err(AttestationError::InvalidExpiration);
        }

        let key = DataKey::Attestation(identity_hash.clone());
        if let Some(previous) = env
            .storage()
            .persistent()
            .get::<DataKey, AttestationRecord>(&key)
        {
            if previous.account != account {
                env.storage()
                    .persistent()
                    .remove(&DataKey::AccountHash(previous.account));
            }
        }

        let record = AttestationRecord {
            identity_hash: identity_hash.clone(),
            account: account.clone(),
            issued_by: signer.clone(),
            issued_at: now,
            expires_at,
            revoked: false,
        };

        env.storage().persistent().set(&key, &record);
        env.storage().persistent().extend_ttl(
            &key,
            PERSISTENT_LIFETIME_THRESHOLD,
            PERSISTENT_BUMP_AMOUNT,
        );

        let account_key = DataKey::AccountHash(account.clone());
        env.storage().persistent().set(&account_key, &identity_hash);
        env.storage().persistent().extend_ttl(
            &account_key,
            PERSISTENT_LIFETIME_THRESHOLD,
            PERSISTENT_BUMP_AMOUNT,
        );

        // A fresh attestation is not revoked, so an earlier revocation no longer describes it.
        // The earlier one stays in the event history.
        env.storage()
            .persistent()
            .remove(&DataKey::Revocation(identity_hash.clone()));

        AttestationIssued {
            identity_hash,
            account,
            expires_at,
        }
        .publish(env);

        Ok(record)
    }

    /// Marks an attestation revoked and records why. The caller has already authorized `signer`.
    fn write_revocation(
        env: &Env,
        signer: Address,
        identity_hash: BytesN<32>,
        reason: RevocationReason,
    ) -> Result<(), AttestationError> {
        let key = DataKey::Attestation(identity_hash.clone());
        let mut record = env
            .storage()
            .persistent()
            .get::<DataKey, AttestationRecord>(&key)
            .ok_or(AttestationError::AttestationNotFound)?;

        if record.revoked {
            return Err(AttestationError::AlreadyRevoked);
        }

        record.revoked = true;
        env.storage().persistent().set(&key, &record);
        env.storage().persistent().extend_ttl(
            &key,
            PERSISTENT_LIFETIME_THRESHOLD,
            PERSISTENT_BUMP_AMOUNT,
        );

        let revocation_key = DataKey::Revocation(identity_hash.clone());
        env.storage().persistent().set(
            &revocation_key,
            &RevocationRecord {
                reason_code: reason.code(),
                revoked_by: signer.clone(),
                revoked_at: env.ledger().timestamp(),
            },
        );
        env.storage().persistent().extend_ttl(
            &revocation_key,
            PERSISTENT_LIFETIME_THRESHOLD,
            PERSISTENT_BUMP_AMOUNT,
        );

        AttestationRevoked {
            identity_hash: identity_hash.clone(),
            revoked_by: signer.clone(),
        }
        .publish(env);
        RevocationReasonRecorded {
            identity_hash,
            reason_code: reason.code(),
            revoked_by: signer,
        }
        .publish(env);

        Ok(())
    }
}

#[contractimpl]
impl AttestationRegistryContract {
    /// Initializes the attestation registry with a contract administrator.
    pub fn initialize(env: Env, admin: Address) -> Result<(), AttestationError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(AttestationError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);
        Ok(())
    }

    /// Authorizes a compliance signer to write and revoke identity attestations.
    pub fn add_signer(env: Env, signer: Address) -> Result<(), AttestationError> {
        Self::require_admin(&env)?;

        let key = DataKey::Signer(signer.clone());
        env.storage().persistent().set(&key, &true);
        env.storage().persistent().extend_ttl(
            &key,
            PERSISTENT_LIFETIME_THRESHOLD,
            PERSISTENT_BUMP_AMOUNT,
        );

        SignerAdded { signer }.publish(&env);
        Ok(())
    }

    /// Revokes a compliance signer's write permissions.
    pub fn remove_signer(env: Env, signer: Address) -> Result<(), AttestationError> {
        Self::require_admin(&env)?;

        let key = DataKey::Signer(signer.clone());
        env.storage().persistent().remove(&key);

        SignerRemoved { signer }.publish(&env);
        Ok(())
    }

    /// Returns `true` if `address` is currently an authorized compliance signer.
    pub fn is_signer(env: Env, address: Address) -> bool {
        env.storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::Signer(address))
            .unwrap_or(false)
    }

    /// Returns the contract administrator address.
    pub fn get_admin(env: Env) -> Result<Address, AttestationError> {
        env.storage()
            .instance()
            .get::<DataKey, Address>(&DataKey::Admin)
            .ok_or(AttestationError::NotInitialized)
    }

    /// Computes the canonical `SHA-256(phone_bytes || salt)` identity hash on-chain.
    pub fn compute_identity_hash(env: Env, phone_bytes: Bytes, salt: Bytes) -> BytesN<32> {
        let mut payload = Bytes::new(&env);
        payload.append(&phone_bytes);
        payload.append(&salt);
        env.crypto().sha256(&payload).into()
    }

    /// Issues or renews an attestation mapping a salted phone-number hash to a Stellar
    /// public key (`account`) with an expiration timestamp. Only authorized compliance
    /// signers may call this method.
    pub fn attest(
        env: Env,
        signer: Address,
        identity_hash: BytesN<32>,
        account: Address,
        expires_at: u64,
    ) -> Result<AttestationRecord, AttestationError> {
        Self::require_compliance_signer(&env, &signer)?;
        Self::write_attestation(&env, &signer, identity_hash, account, expires_at)
    }

    /// Issues or renews up to `MAX_BATCH_SIZE` attestations in one transaction, so onboarding
    /// a group of customers costs one signature and one fee instead of one per customer.
    ///
    /// All or nothing: the signer is authorized once, every entry must pass the checks `attest`
    /// makes, and if any entry is refused the call fails and nothing is written. An identity
    /// hash may appear only once in a batch, because two entries for one hash would leave it
    /// unclear which account was meant. Returns how many attestations were written.
    pub fn batch_attest(
        env: Env,
        signer: Address,
        entries: Vec<AttestationEntry>,
    ) -> Result<u32, AttestationError> {
        // The size is checked before anything else: it costs nothing and needs no storage read.
        let count = entries.len();
        if count == 0 {
            return Err(AttestationError::EmptyBatch);
        }
        if count > MAX_BATCH_SIZE {
            return Err(AttestationError::BatchTooLarge);
        }
        Self::require_compliance_signer(&env, &signer)?;

        // Validate the whole batch before the first write.
        let now = env.ledger().timestamp();
        for i in 0..count {
            let entry = entries.get_unchecked(i);
            if entry.expires_at <= now {
                return Err(AttestationError::InvalidExpiration);
            }
            for j in 0..i {
                if entries.get_unchecked(j).identity_hash == entry.identity_hash {
                    return Err(AttestationError::DuplicateInBatch);
                }
            }
        }

        for entry in entries.iter() {
            Self::write_attestation(
                &env,
                &signer,
                entry.identity_hash,
                entry.account,
                entry.expires_at,
            )?;
        }

        BatchAttested { signer, count }.publish(&env);
        Ok(count)
    }

    /// Revokes an existing identity attestation. Only authorized compliance signers
    /// may call this method.
    pub fn revoke(
        env: Env,
        signer: Address,
        identity_hash: BytesN<32>,
    ) -> Result<(), AttestationError> {
        Self::require_compliance_signer(&env, &signer)?;
        Self::write_revocation(&env, signer, identity_hash, RevocationReason::Unspecified)
    }

    /// Revokes the attestation of `subject` (its identity hash) and records why.
    ///
    /// `reason_code` is a `RevocationReason` code; an unknown code is refused, so the audit
    /// trail never holds a number nobody can interpret. Only authorized compliance signers may
    /// call this. The reason is readable through `get_revocation` and is published in a
    /// `RevocationReasonRecorded` event.
    pub fn revoke_attestation(
        env: Env,
        signer: Address,
        subject: BytesN<32>,
        reason_code: u32,
    ) -> Result<(), AttestationError> {
        Self::require_compliance_signer(&env, &signer)?;
        let reason =
            RevocationReason::from_code(reason_code).ok_or(AttestationError::InvalidReasonCode)?;
        Self::write_revocation(&env, signer, subject, reason)
    }

    /// Trustless read: why, when and by whom `subject` was revoked. `None` when it is not
    /// revoked, was never attested, or was attested again after a revocation.
    pub fn get_revocation(env: Env, subject: BytesN<32>) -> Option<RevocationRecord> {
        env.storage()
            .persistent()
            .get::<DataKey, RevocationRecord>(&DataKey::Revocation(subject))
    }

    /// Trustless read method returning the attestation record for `identity_hash`, if present.
    pub fn get_attestation(env: Env, identity_hash: BytesN<32>) -> Option<AttestationRecord> {
        env.storage()
            .persistent()
            .get::<DataKey, AttestationRecord>(&DataKey::Attestation(identity_hash))
    }

    /// Trustless read method returning the attestation record associated with `account`, if any.
    pub fn get_attestation_by_account(env: Env, account: Address) -> Option<AttestationRecord> {
        let identity_hash = env
            .storage()
            .persistent()
            .get::<DataKey, BytesN<32>>(&DataKey::AccountHash(account))?;
        Self::get_attestation(env, identity_hash)
    }

    /// Trustless verification checking whether `identity_hash` is currently active
    /// (not revoked and not expired).
    pub fn is_valid(env: Env, identity_hash: BytesN<32>) -> bool {
        match Self::get_attestation(env.clone(), identity_hash) {
            Some(record) => Self::record_is_active(&env, &record),
            None => false,
        }
    }

    /// Trustless verification checking whether `identity_hash` is actively attested to `account`.
    pub fn verify_identity(env: Env, identity_hash: BytesN<32>, account: Address) -> bool {
        match Self::get_attestation(env.clone(), identity_hash) {
            Some(record) => record.account == account && Self::record_is_active(&env, &record),
            None => false,
        }
    }

    /// Trustless verification computing `SHA-256(phone_bytes || salt)` and checking
    /// whether the resulting identity hash is actively attested to `account`.
    pub fn verify_phone_with_salt(
        env: Env,
        phone_bytes: Bytes,
        salt: Bytes,
        account: Address,
    ) -> bool {
        let identity_hash = Self::compute_identity_hash(env.clone(), phone_bytes, salt);
        Self::verify_identity(env, identity_hash, account)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger};

    fn setup_env() -> (Env, Address, Address, Address, Address, Address) {
        let env = Env::default();
        env.ledger().with_mut(|li| {
            li.timestamp = 10_000;
            li.sequence_number = 500;
        });
        env.mock_all_auths();

        let contract_id = env.register(AttestationRegistryContract, ());
        let admin = Address::generate(&env);
        let signer = Address::generate(&env);
        let customer = Address::generate(&env);
        let outsider = Address::generate(&env);

        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        client.initialize(&admin);
        client.add_signer(&signer);

        (env, contract_id, admin, signer, customer, outsider)
    }

    #[test]
    fn test_attest_and_trustless_verification() {
        let (env, contract_id, _, signer, customer, outsider) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);

        let phone = Bytes::from_slice(&env, b"+2348012345678");
        let salt = Bytes::from_slice(&env, b"sendam-v1-salt-9f8e7d");
        let hash = client.compute_identity_hash(&phone, &salt);

        let record = client.attest(&signer, &hash, &customer, &20_000);
        assert_eq!(record.identity_hash, hash);
        assert_eq!(record.account, customer);
        assert_eq!(record.issued_by, signer);
        assert_eq!(record.issued_at, 10_000);
        assert_eq!(record.expires_at, 20_000);
        assert!(!record.revoked);

        // Trustless read methods succeed without any authorization.
        env.set_auths(&[]);
        assert!(client.is_valid(&hash));
        assert!(client.verify_identity(&hash, &customer));
        assert!(client.verify_phone_with_salt(&phone, &salt, &customer));
        assert!(!client.verify_identity(&hash, &outsider));

        // Wrong salt fails verification.
        let wrong_salt = Bytes::from_slice(&env, b"wrong-salt");
        assert!(!client.verify_phone_with_salt(&phone, &wrong_salt, &customer));

        // Reverse lookup by account succeeds.
        let by_account = client.get_attestation_by_account(&customer);
        assert_eq!(by_account, Some(record));
    }

    #[test]
    fn test_only_authorized_compliance_signers_can_write_or_revoke() {
        let (env, contract_id, _, signer, customer, outsider) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);

        let phone = Bytes::from_slice(&env, b"+233201234567");
        let salt = Bytes::from_slice(&env, b"salt-abc");
        let hash = client.compute_identity_hash(&phone, &salt);

        // Unauthorized signer cannot attest.
        assert_eq!(
            client.try_attest(&outsider, &hash, &customer, &20_000),
            Err(Ok(AttestationError::UnauthorizedSigner))
        );

        // Authorized signer attests.
        client.attest(&signer, &hash, &customer, &20_000);

        // Unauthorized signer cannot revoke.
        assert_eq!(
            client.try_revoke(&outsider, &hash),
            Err(Ok(AttestationError::UnauthorizedSigner))
        );
        assert!(client.is_valid(&hash));

        // Removing signer revokes their ability to write.
        client.remove_signer(&signer);
        assert!(!client.is_signer(&signer));
        assert_eq!(
            client.try_revoke(&signer, &hash),
            Err(Ok(AttestationError::UnauthorizedSigner))
        );
    }

    #[test]
    fn test_expiration_and_revocation_invalidate_attestation() {
        let (env, contract_id, _, signer, customer, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);

        let hash_a = client.compute_identity_hash(
            &Bytes::from_slice(&env, b"+254700000001"),
            &Bytes::from_slice(&env, b"salt-1"),
        );
        let hash_b = client.compute_identity_hash(
            &Bytes::from_slice(&env, b"+254700000002"),
            &Bytes::from_slice(&env, b"salt-2"),
        );

        client.attest(&signer, &hash_a, &customer, &15_000);
        client.attest(&signer, &hash_b, &customer, &30_000);

        // Advance ledger to 15_000: hash_a expires, hash_b remains valid.
        env.ledger().with_mut(|li| li.timestamp = 15_000);
        assert!(!client.is_valid(&hash_a));
        assert!(!client.verify_identity(&hash_a, &customer));
        assert!(client.is_valid(&hash_b));

        // Revoking hash_b immediately invalidates it.
        client.revoke(&signer, &hash_b);
        assert!(!client.is_valid(&hash_b));
        assert!(!client.verify_identity(&hash_b, &customer));

        // Double revocation fails.
        assert_eq!(
            client.try_revoke(&signer, &hash_b),
            Err(Ok(AttestationError::AlreadyRevoked))
        );
    }

    #[test]
    fn test_reassignment_updates_reverse_account_index() {
        let (env, contract_id, _, signer, customer, new_account) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);

        let hash = client.compute_identity_hash(
            &Bytes::from_slice(&env, b"+2348099999999"),
            &Bytes::from_slice(&env, b"salt-rotate"),
        );

        client.attest(&signer, &hash, &customer, &20_000);
        assert!(client.verify_identity(&hash, &customer));

        // Re-attest same phone hash to a rotated Stellar account.
        client.attest(&signer, &hash, &new_account, &25_000);
        assert!(!client.verify_identity(&hash, &customer));
        assert!(client.verify_identity(&hash, &new_account));
        assert_eq!(client.get_attestation_by_account(&customer), None);
        assert!(client.get_attestation_by_account(&new_account).is_some());
    }

    #[test]
    fn test_validation_and_initialization_errors() {
        let (env, contract_id, admin, signer, customer, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);

        assert_eq!(client.get_admin(), admin);
        assert_eq!(
            client.try_initialize(&admin),
            Err(Ok(AttestationError::AlreadyInitialized))
        );

        let hash = client.compute_identity_hash(
            &Bytes::from_slice(&env, b"+2348000000000"),
            &Bytes::from_slice(&env, b"salt-0"),
        );

        // Expiration <= current ledger timestamp rejected.
        assert_eq!(
            client.try_attest(&signer, &hash, &customer, &10_000),
            Err(Ok(AttestationError::InvalidExpiration))
        );
        assert_eq!(
            client.try_attest(&signer, &hash, &customer, &9_999),
            Err(Ok(AttestationError::InvalidExpiration))
        );

        // Revoking non-existent attestation fails.
        assert_eq!(
            client.try_revoke(&signer, &hash),
            Err(Ok(AttestationError::AttestationNotFound))
        );
    }

    #[test]
    #[should_panic(expected = "Error(Auth, InvalidAction)")]
    fn test_attest_requires_signer_signature() {
        let (env, contract_id, _, signer, customer, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);

        let hash = client.compute_identity_hash(
            &Bytes::from_slice(&env, b"+2348011111111"),
            &Bytes::from_slice(&env, b"salt-auth"),
        );

        env.set_auths(&[]);
        client.attest(&signer, &hash, &customer, &20_000);
    }

    #[test]
    #[should_panic(expected = "Error(Auth, InvalidAction)")]
    fn test_add_signer_requires_admin_auth() {
        let (env, contract_id, _, _, _, outsider) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);

        env.set_auths(&[]);
        client.add_signer(&outsider);
    }

    #[test]
    fn test_renew_expired_attestation_and_unknown_hash() {
        let (env, contract_id, _, signer, customer, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);

        let unknown_hash = client.compute_identity_hash(
            &Bytes::from_slice(&env, b"+000000000000"),
            &Bytes::from_slice(&env, b"none"),
        );
        assert!(!client.is_valid(&unknown_hash));
        assert!(!client.verify_identity(&unknown_hash, &customer));

        let hash = client.compute_identity_hash(
            &Bytes::from_slice(&env, b"+2348055555555"),
            &Bytes::from_slice(&env, b"salt-renew"),
        );
        client.attest(&signer, &hash, &customer, &12_000);
        env.ledger().with_mut(|li| li.timestamp = 12_000);
        assert!(!client.is_valid(&hash));

        // Signer renews attestation with a new future expiration.
        client.attest(&signer, &hash, &customer, &25_000);
        assert!(client.is_valid(&hash));
        assert!(client.verify_identity(&hash, &customer));
    }

    // --- #1096: revocation reason codes and batch attestation ---

    use soroban_sdk::{testutils::Events as _, vec, Event as _, Vec};

    fn hash_of(env: &Env, n: u8) -> BytesN<32> {
        BytesN::from_array(env, &[n; 32])
    }

    fn entry(env: &Env, n: u8, account: &Address, expires_at: u64) -> AttestationEntry {
        AttestationEntry {
            identity_hash: hash_of(env, n),
            account: account.clone(),
            expires_at,
        }
    }

    fn batch_of(env: &Env, size: u8) -> Vec<AttestationEntry> {
        let mut entries = Vec::new(env);
        for n in 0..size {
            entries.push_back(entry(env, n + 1, &Address::generate(env), 20_000));
        }
        entries
    }

    #[test]
    fn test_revoke_attestation_records_reason_and_is_visible() {
        let (env, contract_id, _, signer, customer, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        let hash = hash_of(&env, 7);
        client.attest(&signer, &hash, &customer, &20_000);
        assert_eq!(client.get_revocation(&hash), None);

        env.ledger().with_mut(|li| li.timestamp = 12_345);
        client.revoke_attestation(&signer, &hash, &RevocationReason::SanctionsMatch.code());

        // Visible everywhere a reader looks, with no authorization.
        env.set_auths(&[]);
        assert_eq!(
            client.get_revocation(&hash),
            Some(RevocationRecord {
                reason_code: 2,
                revoked_by: signer.clone(),
                revoked_at: 12_345,
            })
        );
        assert!(client.get_attestation(&hash).unwrap().revoked);
        assert!(
            client
                .get_attestation_by_account(&customer)
                .unwrap()
                .revoked
        );
        assert!(!client.is_valid(&hash));
        assert!(!client.verify_identity(&hash, &customer));
    }

    #[test]
    fn test_revoke_attestation_publishes_typed_events() {
        let (env, contract_id, _, signer, customer, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        let hash = hash_of(&env, 7);
        client.attest(&signer, &hash, &customer, &20_000);

        client.revoke_attestation(&signer, &hash, &RevocationReason::SuspectedFraud.code());

        // Existing listeners still see the revocation; the reason travels in a second event.
        assert_eq!(
            env.events().all().filter_by_contract(&contract_id),
            [
                AttestationRevoked {
                    identity_hash: hash.clone(),
                    revoked_by: signer.clone(),
                }
                .to_xdr(&env, &contract_id),
                RevocationReasonRecorded {
                    identity_hash: hash,
                    reason_code: 3,
                    revoked_by: signer,
                }
                .to_xdr(&env, &contract_id),
            ]
        );
    }

    #[test]
    fn test_every_reason_code_round_trips_and_unknown_codes_are_refused() {
        let (env, contract_id, _, signer, _, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);

        let reasons = [
            RevocationReason::Unspecified,
            RevocationReason::KycExpired,
            RevocationReason::SanctionsMatch,
            RevocationReason::SuspectedFraud,
            RevocationReason::AccountCompromised,
            RevocationReason::SubjectRequest,
            RevocationReason::IssuedInError,
            RevocationReason::RegulatoryOrder,
        ];
        for (i, reason) in reasons.iter().enumerate() {
            // The codes are 0..=7, in this order, and never renumbered.
            assert_eq!(reason.code(), i as u32);
            assert_eq!(RevocationReason::from_code(i as u32), Some(*reason));

            let hash = hash_of(&env, 100 + i as u8);
            client.attest(&signer, &hash, &Address::generate(&env), &20_000);
            client.revoke_attestation(&signer, &hash, &reason.code());
            assert_eq!(client.get_revocation(&hash).unwrap().reason_code, i as u32);
        }

        let hash = hash_of(&env, 1);
        client.attest(&signer, &hash, &Address::generate(&env), &20_000);
        for unknown in [8u32, 9, 255, 1_000, u32::MAX] {
            assert_eq!(RevocationReason::from_code(unknown), None);
            assert_eq!(
                client.try_revoke_attestation(&signer, &hash, &unknown),
                Err(Ok(AttestationError::InvalidReasonCode))
            );
        }
        // A refused code revokes nothing.
        assert!(client.is_valid(&hash));
        assert_eq!(client.get_revocation(&hash), None);
    }

    #[test]
    fn test_revoke_attestation_rejects_unauthorized_callers() {
        let (env, contract_id, _, signer, customer, outsider) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        let hash = hash_of(&env, 7);
        client.attest(&signer, &hash, &customer, &20_000);

        // Someone who signs but is not a compliance signer, and the subject themselves.
        for caller in [&outsider, &customer] {
            assert_eq!(
                client.try_revoke_attestation(caller, &hash, &1),
                Err(Ok(AttestationError::UnauthorizedSigner))
            );
        }
        // A signer the admin has removed.
        client.remove_signer(&signer);
        assert_eq!(
            client.try_revoke_attestation(&signer, &hash, &1),
            Err(Ok(AttestationError::UnauthorizedSigner))
        );

        assert!(client.is_valid(&hash));
        assert_eq!(client.get_revocation(&hash), None);
    }

    #[test]
    #[should_panic(expected = "Error(Auth, InvalidAction)")]
    fn test_revoke_attestation_requires_signer_signature() {
        let (env, contract_id, _, signer, customer, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        let hash = hash_of(&env, 7);
        client.attest(&signer, &hash, &customer, &20_000);

        // The right signer's address, with no signature behind it.
        env.set_auths(&[]);
        client.revoke_attestation(&signer, &hash, &1);
    }

    #[test]
    fn test_revoke_attestation_unknown_subject_and_double_revocation() {
        let (env, contract_id, _, signer, customer, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        assert_eq!(
            client.try_revoke_attestation(&signer, &hash_of(&env, 9), &1),
            Err(Ok(AttestationError::AttestationNotFound))
        );

        let hash = hash_of(&env, 7);
        client.attest(&signer, &hash, &customer, &20_000);
        client.revoke_attestation(&signer, &hash, &RevocationReason::KycExpired.code());
        // A second revocation cannot overwrite the first one's reason.
        assert_eq!(
            client.try_revoke_attestation(&signer, &hash, &RevocationReason::SanctionsMatch.code()),
            Err(Ok(AttestationError::AlreadyRevoked))
        );
        assert_eq!(
            client.try_revoke(&signer, &hash),
            Err(Ok(AttestationError::AlreadyRevoked))
        );
        assert_eq!(client.get_revocation(&hash).unwrap().reason_code, 1);
    }

    #[test]
    fn test_plain_revoke_records_the_unspecified_reason() {
        let (env, contract_id, _, signer, customer, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        let hash = hash_of(&env, 7);
        client.attest(&signer, &hash, &customer, &20_000);

        client.revoke(&signer, &hash);

        assert_eq!(
            client.get_revocation(&hash),
            Some(RevocationRecord {
                reason_code: 0,
                revoked_by: signer,
                revoked_at: 10_000,
            })
        );
    }

    #[test]
    fn test_attesting_again_clears_the_revocation() {
        let (env, contract_id, _, signer, customer, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        let hash = hash_of(&env, 7);
        client.attest(&signer, &hash, &customer, &20_000);
        client.revoke_attestation(&signer, &hash, &RevocationReason::IssuedInError.code());
        assert!(!client.is_valid(&hash));

        client.attest(&signer, &hash, &customer, &30_000);

        assert!(client.is_valid(&hash));
        assert_eq!(client.get_revocation(&hash), None);
        // And it can be revoked again, with a new reason.
        client.revoke_attestation(&signer, &hash, &RevocationReason::SubjectRequest.code());
        assert_eq!(client.get_revocation(&hash).unwrap().reason_code, 5);
    }

    #[test]
    fn test_batch_attest_writes_every_entry() {
        let (env, contract_id, _, signer, _, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        let accounts = [
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
        ];
        let entries = vec![
            &env,
            entry(&env, 1, &accounts[0], 20_000),
            entry(&env, 2, &accounts[1], 30_000),
            entry(&env, 3, &accounts[2], 40_000),
        ];

        assert_eq!(client.batch_attest(&signer, &entries), 3);

        for (i, account) in accounts.iter().enumerate() {
            let hash = hash_of(&env, i as u8 + 1);
            let record = client.get_attestation(&hash).unwrap();
            assert_eq!(record.account, *account);
            assert_eq!(record.issued_by, signer);
            assert_eq!(record.issued_at, 10_000);
            assert_eq!(record.expires_at, 20_000 + 10_000 * i as u64);
            assert!(!record.revoked);
            assert!(client.verify_identity(&hash, account));
            assert_eq!(
                client
                    .get_attestation_by_account(account)
                    .unwrap()
                    .identity_hash,
                hash
            );
        }
    }

    #[test]
    fn test_batch_attest_publishes_one_event_per_entry_and_a_summary() {
        let (env, contract_id, _, signer, _, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        let a = Address::generate(&env);
        let b = Address::generate(&env);

        client.batch_attest(
            &signer,
            &vec![&env, entry(&env, 1, &a, 20_000), entry(&env, 2, &b, 30_000)],
        );

        assert_eq!(
            env.events().all().filter_by_contract(&contract_id),
            [
                AttestationIssued {
                    identity_hash: hash_of(&env, 1),
                    account: a,
                    expires_at: 20_000,
                }
                .to_xdr(&env, &contract_id),
                AttestationIssued {
                    identity_hash: hash_of(&env, 2),
                    account: b,
                    expires_at: 30_000,
                }
                .to_xdr(&env, &contract_id),
                BatchAttested { signer, count: 2 }.to_xdr(&env, &contract_id),
            ]
        );
    }

    #[test]
    fn test_batch_attest_accepts_exactly_twenty_and_rejects_twenty_one() {
        let (env, contract_id, _, signer, _, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        assert_eq!(MAX_BATCH_SIZE, 20);

        assert_eq!(client.batch_attest(&signer, &batch_of(&env, 20)), 20);
        for n in 1..=20u8 {
            assert!(client.is_valid(&hash_of(&env, n)));
        }
    }

    #[test]
    fn test_batch_attest_rejects_oversized_batches_and_writes_nothing() {
        let (env, contract_id, _, signer, _, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);

        for size in [21u8, 22, 50, 200] {
            assert_eq!(
                client.try_batch_attest(&signer, &batch_of(&env, size)),
                Err(Ok(AttestationError::BatchTooLarge))
            );
        }
        // Not the first twenty of them, not any of them.
        for n in 1..=21u8 {
            assert_eq!(client.get_attestation(&hash_of(&env, n)), None);
        }
    }

    #[test]
    fn test_batch_attest_rejects_an_empty_batch() {
        let (env, contract_id, _, signer, _, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        assert_eq!(
            client.try_batch_attest(&signer, &Vec::new(&env)),
            Err(Ok(AttestationError::EmptyBatch))
        );
    }

    #[test]
    fn test_batch_attest_is_all_or_nothing() {
        let (env, contract_id, _, signer, _, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        let account = Address::generate(&env);

        // The last entry has already expired.
        let entries = vec![
            &env,
            entry(&env, 1, &account, 20_000),
            entry(&env, 2, &account, 20_000),
            entry(&env, 3, &account, 10_000),
        ];
        assert_eq!(
            client.try_batch_attest(&signer, &entries),
            Err(Ok(AttestationError::InvalidExpiration))
        );
        for n in 1..=3u8 {
            assert_eq!(client.get_attestation(&hash_of(&env, n)), None);
        }
        assert_eq!(client.get_attestation_by_account(&account), None);
    }

    #[test]
    fn test_batch_attest_rejects_a_repeated_identity_hash() {
        let (env, contract_id, _, signer, _, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        let a = Address::generate(&env);
        let b = Address::generate(&env);

        let entries = vec![
            &env,
            entry(&env, 1, &a, 20_000),
            entry(&env, 2, &a, 20_000),
            entry(&env, 1, &b, 20_000),
        ];
        assert_eq!(
            client.try_batch_attest(&signer, &entries),
            Err(Ok(AttestationError::DuplicateInBatch))
        );
        assert_eq!(client.get_attestation(&hash_of(&env, 1)), None);
    }

    #[test]
    fn test_batch_attest_rejects_unauthorized_callers() {
        let (env, contract_id, _, signer, _, outsider) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        let entries = batch_of(&env, 2);

        assert_eq!(
            client.try_batch_attest(&outsider, &entries),
            Err(Ok(AttestationError::UnauthorizedSigner))
        );
        client.remove_signer(&signer);
        assert_eq!(
            client.try_batch_attest(&signer, &entries),
            Err(Ok(AttestationError::UnauthorizedSigner))
        );
        assert_eq!(client.get_attestation(&hash_of(&env, 1)), None);
    }

    #[test]
    #[should_panic(expected = "Error(Auth, InvalidAction)")]
    fn test_batch_attest_requires_signer_signature() {
        let (env, contract_id, _, signer, _, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        env.set_auths(&[]);
        client.batch_attest(&signer, &batch_of(&env, 2));
    }

    #[test]
    fn test_batch_attest_renews_and_reassigns_like_attest() {
        let (env, contract_id, _, signer, customer, _) = setup_env();
        let client = AttestationRegistryContractClient::new(&env, &contract_id);
        let hash = hash_of(&env, 1);
        client.attest(&signer, &hash, &customer, &20_000);
        client.revoke_attestation(&signer, &hash, &RevocationReason::IssuedInError.code());

        // The same hash, now for another account, in a batch.
        let replacement = Address::generate(&env);
        client.batch_attest(&signer, &vec![&env, entry(&env, 1, &replacement, 30_000)]);

        assert!(client.verify_identity(&hash, &replacement));
        assert!(!client.verify_identity(&hash, &customer));
        assert_eq!(client.get_attestation_by_account(&customer), None);
        assert_eq!(client.get_revocation(&hash), None);
    }
}
