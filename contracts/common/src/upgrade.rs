use soroban_sdk::{
    contractclient, contracterror, contractevent, contracttype, Address, BytesN,
    ContractExecutable, Env,
};

// The events below keep the topics and data the contract has always published, so anything
// reading them sees no change: topics `(name, admin)`, and the data either one value or a
// list of values.

/// The admin role was handed to `new_admin`. Topics `("set_adm", admin)`, data `new_admin`.
#[contractevent(topics = ["set_adm"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminChanged {
    #[topic]
    pub admin: Address,
    pub new_admin: Address,
}

/// An upgrade was proposed. Topics `("propose", admin)`, data `(new_wasm_hash, unlock_at)`.
#[contractevent(topics = ["propose"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeProposed {
    #[topic]
    pub admin: Address,
    pub new_wasm_hash: BytesN<32>,
    pub unlock_at: u64,
}

/// A pending upgrade was cancelled. Topics `("cancel", admin)`, data `new_wasm_hash`.
#[contractevent(topics = ["cancel"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeCancelled {
    #[topic]
    pub admin: Address,
    pub new_wasm_hash: BytesN<32>,
}

/// The contract code was replaced. Topics `("upgrade", admin)`, data
/// `(old_wasm_hash, new_wasm_hash)`.
#[contractevent(topics = ["upgrade"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Upgraded {
    #[topic]
    pub admin: Address,
    pub old_wasm_hash: BytesN<32>,
    pub new_wasm_hash: BytesN<32>,
}

/// Required timelock duration before a proposed WASM upgrade can be executed.
/// Enforces a 48-hour delay (172,800 seconds).
pub const TIMELOCK_DELAY_SECONDS: u64 = 48 * 60 * 60;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum UpgradeError {
    /// Caller is not the authorized contract administrator.
    NotAdmin = 1,
    /// Contract admin has already been initialized.
    AlreadyInitialized = 2,
    /// Contract admin has not been initialized.
    NotInitialized = 3,
    /// No upgrade proposal is currently pending.
    NoUpgradePending = 4,
    /// 48-hour timelock has not expired yet.
    TimelockNotExpired = 5,
    /// Provided WASM hash does not match the pending proposal.
    HashMismatch = 6,
    /// No admin transfer is currently proposed.
    NoAdminPending = 7,
    /// Caller is not the address the admin role was offered to.
    NotPendingAdmin = 8,
    /// The proposed admin is already the admin.
    AlreadyAdmin = 9,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum UpgradeDataKey {
    Admin,
    CurrentWasmHash,
    PendingUpgrade,
    /// The address the admin role has been offered to and that has not accepted yet.
    PendingAdmin,
}

/// The current admin offered the role to `pending_admin`. `superseded` is the earlier offer
/// this one replaces, if there was one.
#[contractevent(topics = ["admin", "proposed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminTransferProposed {
    #[topic]
    pub current_admin: Address,
    pub pending_admin: Address,
    pub superseded: Option<Address>,
}

/// `new_admin` accepted the role and is now the admin.
#[contractevent(topics = ["admin", "accepted"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminTransferAccepted {
    #[topic]
    pub new_admin: Address,
    pub previous_admin: Address,
}

/// The current admin withdrew the offer to `cancelled_admin` before it was accepted.
#[contractevent(topics = ["admin", "cancelled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminTransferCancelled {
    #[topic]
    pub current_admin: Address,
    pub cancelled_admin: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeProposal {
    pub new_wasm_hash: BytesN<32>,
    pub proposed_at: u64,
    pub unlock_at: u64,
}

/// Helper struct providing reusable upgrade and admin management methods.
pub struct UpgradeManager;

impl UpgradeManager {
    /// Initialize the contract administrator and initial WASM hash.
    /// Can only be called once.
    pub fn init(
        env: &Env,
        admin: &Address,
        initial_wasm_hash: &BytesN<32>,
    ) -> Result<(), UpgradeError> {
        if env.storage().instance().has(&UpgradeDataKey::Admin) {
            return Err(UpgradeError::AlreadyInitialized);
        }
        env.storage().instance().set(&UpgradeDataKey::Admin, admin);
        env.storage()
            .instance()
            .set(&UpgradeDataKey::CurrentWasmHash, initial_wasm_hash);
        Ok(())
    }

    /// Check if a given caller is the active administrator.
    pub fn is_admin(env: &Env, caller: &Address) -> bool {
        match env
            .storage()
            .instance()
            .get::<_, Address>(&UpgradeDataKey::Admin)
        {
            Some(admin) => &admin == caller,
            None => false,
        }
    }

    /// Require caller authorization and assert they are the administrator.
    pub fn assert_admin(env: &Env, caller: &Address) -> Result<(), UpgradeError> {
        caller.require_auth();
        if !Self::is_admin(env, caller) {
            return Err(UpgradeError::NotAdmin);
        }
        Ok(())
    }

    /// Retrieve the current administrator address.
    pub fn get_admin(env: &Env) -> Result<Address, UpgradeError> {
        env.storage()
            .instance()
            .get::<_, Address>(&UpgradeDataKey::Admin)
            .ok_or(UpgradeError::NotInitialized)
    }

    /// Update the administrator address in one step, gated by current admin authorization.
    ///
    /// Prefer `propose_admin` followed by `accept_admin`. This call takes effect at once,
    /// so a mistyped address hands the contract to nobody and its upgrades can never be
    /// authorized again. It is kept because the `Upgradeable` interface exposes it.
    pub fn set_admin(
        env: &Env,
        current_admin: &Address,
        new_admin: &Address,
    ) -> Result<(), UpgradeError> {
        Self::assert_admin(env, current_admin)?;
        env.storage()
            .instance()
            .set(&UpgradeDataKey::Admin, new_admin);
        // An offer made by the outgoing admin dies with its term. Left standing, its
        // recipient could accept later and take the role from the new admin.
        env.storage()
            .instance()
            .remove(&UpgradeDataKey::PendingAdmin);
        env.storage()
            .instance()
            .set(&UpgradeDataKey::Admin, new_admin);
        AdminChanged {
            admin: current_admin.clone(),
            new_admin: new_admin.clone(),
        }
        .publish(env);
        Ok(())
    }

    /// The address the admin role has been offered to, if an offer is open.
    pub fn get_pending_admin(env: &Env) -> Option<Address> {
        env.storage()
            .instance()
            .get::<_, Address>(&UpgradeDataKey::PendingAdmin)
    }

    /// Step one of an admin handoff: the current admin offers the role to `pending_admin`.
    ///
    /// Nothing changes hands here. `current_admin` stays the admin, with every power it had,
    /// until `pending_admin` calls `accept_admin`. That second signature is the point: an
    /// address that was mistyped, or whose key is lost, can never accept, so the role cannot
    /// be sent somewhere it cannot be used from.
    ///
    /// Proposing again replaces an open offer; only the latest one can be accepted.
    pub fn propose_admin(
        env: &Env,
        current_admin: &Address,
        pending_admin: &Address,
    ) -> Result<(), UpgradeError> {
        Self::assert_admin(env, current_admin)?;
        if pending_admin == current_admin {
            return Err(UpgradeError::AlreadyAdmin);
        }

        let superseded = Self::get_pending_admin(env);
        env.storage()
            .instance()
            .set(&UpgradeDataKey::PendingAdmin, pending_admin);

        AdminTransferProposed {
            current_admin: current_admin.clone(),
            pending_admin: pending_admin.clone(),
            superseded,
        }
        .publish(env);
        Ok(())
    }

    /// Step two: the address the role was offered to takes it.
    ///
    /// Requires `pending_admin`'s own authorization, and that it is the address of the open
    /// offer. The previous admin loses the role in the same call.
    pub fn accept_admin(env: &Env, pending_admin: &Address) -> Result<(), UpgradeError> {
        pending_admin.require_auth();

        let offered = Self::get_pending_admin(env).ok_or(UpgradeError::NoAdminPending)?;
        if &offered != pending_admin {
            return Err(UpgradeError::NotPendingAdmin);
        }
        let previous_admin = Self::get_admin(env)?;

        env.storage()
            .instance()
            .set(&UpgradeDataKey::Admin, pending_admin);
        env.storage()
            .instance()
            .remove(&UpgradeDataKey::PendingAdmin);

        AdminTransferAccepted {
            new_admin: pending_admin.clone(),
            previous_admin,
        }
        .publish(env);
        Ok(())
    }

    /// The current admin withdraws an open offer before it is accepted.
    pub fn cancel_admin_transfer(env: &Env, current_admin: &Address) -> Result<(), UpgradeError> {
        Self::assert_admin(env, current_admin)?;

        let cancelled_admin = Self::get_pending_admin(env).ok_or(UpgradeError::NoAdminPending)?;
        env.storage()
            .instance()
            .remove(&UpgradeDataKey::PendingAdmin);

        AdminTransferCancelled {
            current_admin: current_admin.clone(),
            cancelled_admin,
        }
        .publish(env);
        Ok(())
    }

    /// Retrieve the tracked current WASM hash of the contract.
    pub fn get_current_wasm_hash(env: &Env) -> BytesN<32> {
        env.storage()
            .instance()
            .get::<_, BytesN<32>>(&UpgradeDataKey::CurrentWasmHash)
            .unwrap_or_else(|| BytesN::from_array(env, &[0u8; 32]))
    }

    /// Retrieve the currently pending upgrade proposal, if any.
    pub fn get_pending_upgrade(env: &Env) -> Option<UpgradeProposal> {
        env.storage()
            .instance()
            .get::<_, UpgradeProposal>(&UpgradeDataKey::PendingUpgrade)
    }

    /// Propose a new WASM hash for code upgrade.
    /// Initiates a 48-hour timelock countdown.
    pub fn propose_upgrade(
        env: &Env,
        admin: &Address,
        new_wasm_hash: &BytesN<32>,
    ) -> Result<u64, UpgradeError> {
        Self::assert_admin(env, admin)?;

        let now = env.ledger().timestamp();
        let unlock_at = now + TIMELOCK_DELAY_SECONDS;

        let proposal = UpgradeProposal {
            new_wasm_hash: new_wasm_hash.clone(),
            proposed_at: now,
            unlock_at,
        };

        env.storage()
            .instance()
            .set(&UpgradeDataKey::PendingUpgrade, &proposal);

        // Emit proposal event with target hash and unlock timestamp
        UpgradeProposed {
            admin: admin.clone(),
            new_wasm_hash: new_wasm_hash.clone(),
            unlock_at,
        }
        .publish(env);

        Ok(unlock_at)
    }

    /// Cancel a pending upgrade proposal.
    pub fn cancel_upgrade(env: &Env, admin: &Address) -> Result<(), UpgradeError> {
        Self::assert_admin(env, admin)?;

        if let Some(proposal) = Self::get_pending_upgrade(env) {
            env.storage()
                .instance()
                .remove(&UpgradeDataKey::PendingUpgrade);
            UpgradeCancelled {
                admin: admin.clone(),
                new_wasm_hash: proposal.new_wasm_hash,
            }
            .publish(env);
            Ok(())
        } else {
            Err(UpgradeError::NoUpgradePending)
        }
    }

    /// Execute the code upgrade after the 48-hour timelock has elapsed.
    ///
    /// - Checks admin authorization.
    /// - Verifies that a proposal exists and matches `new_wasm_hash`.
    /// - Enforces that `env.ledger().timestamp() >= proposal.unlock_at`.
    /// - Replaces contract bytecode using `env.deployer().update_current_contract_wasm()`.
    /// - Emits `upgrade` event with `(old_wasm_hash, new_wasm_hash)`.
    pub fn upgrade(
        env: &Env,
        admin: &Address,
        new_wasm_hash: &BytesN<32>,
    ) -> Result<(), UpgradeError> {
        Self::assert_admin(env, admin)?;

        let proposal = match Self::get_pending_upgrade(env) {
            Some(p) => p,
            None => {
                // If no proposal has been scheduled yet, schedule one and enforce 48-hour timelock
                Self::propose_upgrade(env, admin, new_wasm_hash)?;
                return Err(UpgradeError::TimelockNotExpired);
            }
        };

        if &proposal.new_wasm_hash != new_wasm_hash {
            return Err(UpgradeError::HashMismatch);
        }

        let now = env.ledger().timestamp();
        if now < proposal.unlock_at {
            return Err(UpgradeError::TimelockNotExpired);
        }

        let old_wasm_hash = Self::get_current_wasm_hash(env);

        // Update contract bytecode via Soroban deployer
        env.deployer()
            .update_current_contract(ContractExecutable::Wasm(new_wasm_hash.clone()));

        // Update recorded WASM hash and clear pending proposal
        env.storage()
            .instance()
            .set(&UpgradeDataKey::CurrentWasmHash, new_wasm_hash);
        env.storage()
            .instance()
            .remove(&UpgradeDataKey::PendingUpgrade);

        // Emit upgrade event: topic = (symbol_short!("upgrade"), admin), data = (old_wasm_hash, new_wasm_hash)
        Upgraded {
            admin: admin.clone(),
            old_wasm_hash,
            new_wasm_hash: new_wasm_hash.clone(),
        }
        .publish(env);

        Ok(())
    }
}

// Top-level module convenience functions
pub fn init_admin(
    env: &Env,
    admin: &Address,
    initial_wasm_hash: &BytesN<32>,
) -> Result<(), UpgradeError> {
    UpgradeManager::init(env, admin, initial_wasm_hash)
}

pub fn is_admin(env: &Env, caller: &Address) -> bool {
    UpgradeManager::is_admin(env, caller)
}

pub fn get_admin(env: &Env) -> Result<Address, UpgradeError> {
    UpgradeManager::get_admin(env)
}

pub fn set_admin(
    env: &Env,
    current_admin: &Address,
    new_admin: &Address,
) -> Result<(), UpgradeError> {
    UpgradeManager::set_admin(env, current_admin, new_admin)
}

pub fn propose_admin(
    env: &Env,
    current_admin: &Address,
    pending_admin: &Address,
) -> Result<(), UpgradeError> {
    UpgradeManager::propose_admin(env, current_admin, pending_admin)
}

pub fn accept_admin(env: &Env, pending_admin: &Address) -> Result<(), UpgradeError> {
    UpgradeManager::accept_admin(env, pending_admin)
}

pub fn cancel_admin_transfer(env: &Env, current_admin: &Address) -> Result<(), UpgradeError> {
    UpgradeManager::cancel_admin_transfer(env, current_admin)
}

pub fn get_pending_admin(env: &Env) -> Option<Address> {
    UpgradeManager::get_pending_admin(env)
}

pub fn propose_upgrade(
    env: &Env,
    admin: &Address,
    new_wasm_hash: &BytesN<32>,
) -> Result<u64, UpgradeError> {
    UpgradeManager::propose_upgrade(env, admin, new_wasm_hash)
}

pub fn get_pending_upgrade(env: &Env) -> Option<UpgradeProposal> {
    UpgradeManager::get_pending_upgrade(env)
}

pub fn cancel_upgrade(env: &Env, admin: &Address) -> Result<(), UpgradeError> {
    UpgradeManager::cancel_upgrade(env, admin)
}

pub fn upgrade(env: &Env, admin: &Address, new_wasm_hash: &BytesN<32>) -> Result<(), UpgradeError> {
    UpgradeManager::upgrade(env, admin, new_wasm_hash)
}

/// Standard interface trait that upgradeable contracts can implement.
#[contractclient(name = "UpgradeableClient")]
pub trait Upgradeable {
    /// Initialize admin role and initial WASM hash.
    fn init(env: Env, admin: Address, initial_wasm_hash: BytesN<32>);

    /// Returns the current admin address.
    fn get_admin(env: Env) -> Address;

    /// Update administrator.
    fn set_admin(env: Env, current_admin: Address, new_admin: Address);

    /// Propose a new code hash with 48h timelock. Returns unlock timestamp.
    fn propose_upgrade(env: Env, admin: Address, new_wasm_hash: BytesN<32>) -> u64;

    /// Cancel a pending upgrade proposal.
    fn cancel_upgrade(env: Env, admin: Address);

    /// Returns current pending upgrade, if any.
    fn get_pending_upgrade(env: Env) -> Option<UpgradeProposal>;

    /// Returns current WASM hash.
    fn get_wasm_hash(env: Env) -> BytesN<32>;

    /// Execute upgrade. Gated by admin auth and 48-hour timelock.
    fn upgrade(env: Env, admin: Address, new_wasm_hash: BytesN<32>);
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        contract, contractimpl, symbol_short,
        testutils::{Address as _, Events, Ledger},
        vec, Address, BytesN, Env, IntoVal,
    };

    #[contract]
    pub struct MockUpgradeableContract;

    #[contractimpl]
    impl Upgradeable for MockUpgradeableContract {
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

    fn setup_env() -> (
        Env,
        Address,
        Address,
        MockUpgradeableContractClient<'static>,
    ) {
        let env = Env::default();
        env.mock_all_auths();

        let contract_id = env.register(MockUpgradeableContract, ());
        let client = MockUpgradeableContractClient::new(&env, &contract_id);

        let admin = Address::generate(&env);
        let attacker = Address::generate(&env);

        let initial_wasm = BytesN::from_array(&env, &[1u8; 32]);
        client.init(&admin, &initial_wasm);

        (env, admin, attacker, client)
    }

    #[test]
    fn test_admin_initialization_and_reinitialization() {
        let (env, admin, _, client) = setup_env();
        assert_eq!(client.get_admin(), admin);

        // Reinitialization must fail
        let duplicate_admin = Address::generate(&env);
        let new_hash = BytesN::from_array(&env, &[2u8; 32]);
        let res = client.try_init(&duplicate_admin, &new_hash);
        assert!(res.is_err());
    }

    #[test]
    fn test_set_admin_role() {
        let (env, admin, _, client) = setup_env();
        let new_admin = Address::generate(&env);

        client.set_admin(&admin, &new_admin);
        assert_eq!(client.get_admin(), new_admin);
    }

    #[test]
    fn test_propose_upgrade_records_timelock_and_emits_event() {
        let (env, admin, _, client) = setup_env();
        let new_wasm = BytesN::from_array(&env, &[2u8; 32]);

        let start_time = 100_000u64;
        env.ledger().set_timestamp(start_time);

        let unlock_at = client.propose_upgrade(&admin, &new_wasm);
        assert_eq!(unlock_at, start_time + TIMELOCK_DELAY_SECONDS);

        let pending = client.get_pending_upgrade().unwrap();
        assert_eq!(pending.new_wasm_hash, new_wasm);
        assert_eq!(pending.proposed_at, start_time);
        assert_eq!(pending.unlock_at, start_time + TIMELOCK_DELAY_SECONDS);
    }

    #[test]
    fn test_upgrade_fails_before_48h_timelock_expires() {
        let (env, admin, _, client) = setup_env();
        let new_wasm = BytesN::from_array(&env, &[2u8; 32]);

        let start_time = 1_000_000u64;
        env.ledger().set_timestamp(start_time);

        client.propose_upgrade(&admin, &new_wasm);

        // Advance 24 hours (less than 48 hours required)
        env.ledger().set_timestamp(start_time + 24 * 3600);

        let res = client.try_upgrade(&admin, &new_wasm);
        assert!(res.is_err());
    }

    #[test]
    fn test_cancel_upgrade_clears_pending_proposal() {
        let (env, admin, _, client) = setup_env();
        let new_wasm = BytesN::from_array(&env, &[2u8; 32]);

        client.propose_upgrade(&admin, &new_wasm);
        assert!(client.get_pending_upgrade().is_some());

        client.cancel_upgrade(&admin);
        assert!(client.get_pending_upgrade().is_none());
    }

    #[test]
    fn test_upgrade_hash_mismatch_fails() {
        let (env, admin, _, client) = setup_env();
        let proposed_wasm = BytesN::from_array(&env, &[2u8; 32]);
        let different_wasm = BytesN::from_array(&env, &[3u8; 32]);

        let start_time = 1_000_000u64;
        env.ledger().set_timestamp(start_time);

        client.propose_upgrade(&admin, &proposed_wasm);

        // Advance past timelock
        env.ledger()
            .set_timestamp(start_time + TIMELOCK_DELAY_SECONDS + 1);

        // Attempt upgrade with mismatched hash
        let res = client.try_upgrade(&admin, &different_wasm);
        assert!(res.is_err());
    }

    // --- #1093: two-step admin ownership transfer ---

    use soroban_sdk::{
        testutils::{MockAuth, MockAuthInvoke},
        Event as _,
    };

    /// The same helpers behind entry points that return their `Result`, so a test can tell
    /// which error came back. (The `Upgradeable` impl above unwraps.)
    #[contract]
    pub struct TwoStepAdminContract;

    #[contractimpl]
    impl TwoStepAdminContract {
        pub fn init(env: Env, admin: Address) -> Result<(), UpgradeError> {
            UpgradeManager::init(&env, &admin, &BytesN::from_array(&env, &[1u8; 32]))
        }
        pub fn admin(env: Env) -> Result<Address, UpgradeError> {
            UpgradeManager::get_admin(&env)
        }
        pub fn pending_admin(env: Env) -> Option<Address> {
            get_pending_admin(&env)
        }
        pub fn propose_admin(
            env: Env,
            current: Address,
            pending: Address,
        ) -> Result<(), UpgradeError> {
            propose_admin(&env, &current, &pending)
        }
        pub fn accept_admin(env: Env, pending: Address) -> Result<(), UpgradeError> {
            accept_admin(&env, &pending)
        }
        pub fn cancel_transfer(env: Env, current: Address) -> Result<(), UpgradeError> {
            cancel_admin_transfer(&env, &current)
        }
        pub fn set_admin(
            env: Env,
            current: Address,
            new_admin: Address,
        ) -> Result<(), UpgradeError> {
            UpgradeManager::set_admin(&env, &current, &new_admin)
        }
        /// Something only the admin may do, to show who holds the role.
        pub fn admin_only(env: Env, caller: Address) -> Result<(), UpgradeError> {
            UpgradeManager::assert_admin(&env, &caller)
        }
    }

    struct TwoStep {
        env: Env,
        id: Address,
        admin: Address,
        successor: Address,
        attacker: Address,
    }

    impl TwoStep {
        fn new() -> Self {
            let env = Env::default();
            env.mock_all_auths();
            let id = env.register(TwoStepAdminContract, ());
            let admin = Address::generate(&env);
            let successor = Address::generate(&env);
            let attacker = Address::generate(&env);
            TwoStepAdminContractClient::new(&env, &id).init(&admin);
            Self {
                env,
                id,
                admin,
                successor,
                attacker,
            }
        }

        fn client(&self) -> TwoStepAdminContractClient<'_> {
            TwoStepAdminContractClient::new(&self.env, &self.id)
        }
    }

    #[test]
    fn test_successful_handoff_takes_both_signatures() {
        let t = TwoStep::new();
        let client = t.client();

        client.propose_admin(&t.admin, &t.successor);
        // Proposing moves nothing: the old admin is still the admin.
        assert_eq!(client.admin(), t.admin);
        assert_eq!(client.pending_admin(), Some(t.successor.clone()));
        assert_eq!(client.try_admin_only(&t.admin), Ok(Ok(())));
        assert_eq!(
            client.try_admin_only(&t.successor),
            Err(Ok(UpgradeError::NotAdmin))
        );

        client.accept_admin(&t.successor);
        assert_eq!(client.admin(), t.successor);
        assert_eq!(client.pending_admin(), None);
        // The role moved: the successor has it and the old admin does not.
        assert_eq!(client.try_admin_only(&t.successor), Ok(Ok(())));
        assert_eq!(
            client.try_admin_only(&t.admin),
            Err(Ok(UpgradeError::NotAdmin))
        );
    }

    #[test]
    fn test_unauthorized_acceptance_is_rejected() {
        let t = TwoStep::new();
        let client = t.client();
        client.propose_admin(&t.admin, &t.successor);

        // An attacker signs for itself: it is not the address the role was offered to.
        assert_eq!(
            client.try_accept_admin(&t.attacker),
            Err(Ok(UpgradeError::NotPendingAdmin))
        );
        // The outgoing admin cannot accept on the successor's behalf either.
        assert_eq!(
            client.try_accept_admin(&t.admin),
            Err(Ok(UpgradeError::NotPendingAdmin))
        );

        assert_eq!(client.admin(), t.admin);
        assert_eq!(client.pending_admin(), Some(t.successor.clone()));
    }

    #[test]
    fn test_accept_requires_the_pending_admins_own_signature() {
        let t = TwoStep::new();
        let client = t.client();
        client.propose_admin(&t.admin, &t.successor);

        // Only the old admin signs this call that names the successor.
        t.env.set_auths(&[]);
        let forged = client
            .mock_auths(&[MockAuth {
                address: &t.admin,
                invoke: &MockAuthInvoke {
                    contract: &t.id,
                    fn_name: "accept_admin",
                    args: (t.successor.clone(),).into_val(&t.env),
                    sub_invokes: &[],
                },
            }])
            .try_accept_admin(&t.successor);
        assert!(forged.is_err());

        t.env.mock_all_auths();
        assert_eq!(client.admin(), t.admin);
        assert_eq!(client.pending_admin(), Some(t.successor.clone()));
    }

    #[test]
    fn test_propose_requires_the_current_admin() {
        let t = TwoStep::new();
        let client = t.client();

        // Signed, but not by the admin.
        assert_eq!(
            client.try_propose_admin(&t.attacker, &t.attacker),
            Err(Ok(UpgradeError::NotAdmin))
        );
        assert_eq!(client.pending_admin(), None);

        // Naming the admin without its signature.
        t.env.set_auths(&[]);
        assert!(client.try_propose_admin(&t.admin, &t.attacker).is_err());
        t.env.mock_all_auths();
        assert_eq!(client.pending_admin(), None);
    }

    #[test]
    fn test_accept_without_a_proposal_is_rejected() {
        let t = TwoStep::new();
        assert_eq!(
            t.client().try_accept_admin(&t.successor),
            Err(Ok(UpgradeError::NoAdminPending))
        );
        assert_eq!(t.client().admin(), t.admin);
    }

    #[test]
    fn test_current_admin_can_cancel_a_pending_proposal() {
        let t = TwoStep::new();
        let client = t.client();
        client.propose_admin(&t.admin, &t.successor);

        client.cancel_transfer(&t.admin);

        assert_eq!(client.pending_admin(), None);
        // The withdrawn offer can no longer be accepted.
        assert_eq!(
            client.try_accept_admin(&t.successor),
            Err(Ok(UpgradeError::NoAdminPending))
        );
        assert_eq!(client.admin(), t.admin);
    }

    #[test]
    fn test_only_the_current_admin_can_cancel() {
        let t = TwoStep::new();
        let client = t.client();
        client.propose_admin(&t.admin, &t.successor);

        for caller in [&t.attacker, &t.successor] {
            assert_eq!(
                client.try_cancel_transfer(caller),
                Err(Ok(UpgradeError::NotAdmin))
            );
        }
        assert_eq!(client.pending_admin(), Some(t.successor.clone()));

        // And there has to be something to cancel.
        client.cancel_transfer(&t.admin);
        assert_eq!(
            client.try_cancel_transfer(&t.admin),
            Err(Ok(UpgradeError::NoAdminPending))
        );
    }

    #[test]
    fn test_a_new_proposal_supersedes_the_old_one() {
        let t = TwoStep::new();
        let client = t.client();
        let second = Address::generate(&t.env);

        client.propose_admin(&t.admin, &t.successor);
        client.propose_admin(&t.admin, &second);

        assert_eq!(client.pending_admin(), Some(second.clone()));
        // The first address was replaced and can no longer accept.
        assert_eq!(
            client.try_accept_admin(&t.successor),
            Err(Ok(UpgradeError::NotPendingAdmin))
        );
        client.accept_admin(&second);
        assert_eq!(client.admin(), second);
    }

    #[test]
    fn test_proposing_the_current_admin_is_rejected() {
        let t = TwoStep::new();
        assert_eq!(
            t.client().try_propose_admin(&t.admin, &t.admin),
            Err(Ok(UpgradeError::AlreadyAdmin))
        );
        assert_eq!(t.client().pending_admin(), None);
    }

    #[test]
    fn test_a_mistyped_address_cannot_lock_the_contract() {
        let t = TwoStep::new();
        let client = t.client();
        // An address nobody holds the key for: it will never sign.
        let mistyped = Address::generate(&t.env);

        client.propose_admin(&t.admin, &mistyped);

        // The admin still controls the contract, and can correct the mistake.
        assert_eq!(client.try_admin_only(&t.admin), Ok(Ok(())));
        client.propose_admin(&t.admin, &t.successor);
        client.accept_admin(&t.successor);
        assert_eq!(client.admin(), t.successor);
    }

    #[test]
    fn test_the_new_admin_can_hand_the_role_on_and_the_old_one_cannot() {
        let t = TwoStep::new();
        let client = t.client();
        client.propose_admin(&t.admin, &t.successor);
        client.accept_admin(&t.successor);

        let third = Address::generate(&t.env);
        assert_eq!(
            client.try_propose_admin(&t.admin, &third),
            Err(Ok(UpgradeError::NotAdmin))
        );
        client.propose_admin(&t.successor, &third);
        client.accept_admin(&third);
        assert_eq!(client.admin(), third);
    }

    #[test]
    fn test_an_accepted_offer_cannot_be_accepted_twice() {
        let t = TwoStep::new();
        let client = t.client();
        client.propose_admin(&t.admin, &t.successor);
        client.accept_admin(&t.successor);
        assert_eq!(
            client.try_accept_admin(&t.successor),
            Err(Ok(UpgradeError::NoAdminPending))
        );
    }

    #[test]
    fn test_single_step_set_admin_clears_a_pending_offer() {
        let t = TwoStep::new();
        let client = t.client();
        let direct = Address::generate(&t.env);
        client.propose_admin(&t.admin, &t.successor);

        client.set_admin(&t.admin, &direct);

        // Otherwise the successor could accept later and take the role from `direct`.
        assert_eq!(client.pending_admin(), None);
        assert_eq!(
            client.try_accept_admin(&t.successor),
            Err(Ok(UpgradeError::NoAdminPending))
        );
        assert_eq!(client.admin(), direct);
    }

    #[test]
    fn test_proposal_and_acceptance_emit_typed_events() {
        let t = TwoStep::new();
        let client = t.client();

        client.propose_admin(&t.admin, &t.successor);
        assert_eq!(
            t.env.events().all().filter_by_contract(&t.id),
            [AdminTransferProposed {
                current_admin: t.admin.clone(),
                pending_admin: t.successor.clone(),
                superseded: None,
            }
            .to_xdr(&t.env, &t.id),]
        );

        client.accept_admin(&t.successor);
        assert_eq!(
            t.env.events().all().filter_by_contract(&t.id),
            [AdminTransferAccepted {
                new_admin: t.successor.clone(),
                previous_admin: t.admin.clone(),
            }
            .to_xdr(&t.env, &t.id),]
        );
    }

    #[test]
    fn test_superseding_and_cancelling_emit_typed_events() {
        let t = TwoStep::new();
        let client = t.client();
        let second = Address::generate(&t.env);
        client.propose_admin(&t.admin, &t.successor);

        client.propose_admin(&t.admin, &second);
        assert_eq!(
            t.env.events().all().filter_by_contract(&t.id),
            [AdminTransferProposed {
                current_admin: t.admin.clone(),
                pending_admin: second.clone(),
                superseded: Some(t.successor.clone()),
            }
            .to_xdr(&t.env, &t.id),]
        );

        client.cancel_transfer(&t.admin);
        assert_eq!(
            t.env.events().all().filter_by_contract(&t.id),
            [AdminTransferCancelled {
                current_admin: t.admin.clone(),
                cancelled_admin: second,
            }
            .to_xdr(&t.env, &t.id),]
        );
    }

    /// The typed events must publish exactly what `env.events().publish(topics, data)` did
    /// before the migration.
    #[test]
    fn test_events_keep_their_published_format() {
        let (env, admin, _attacker, client) = setup_env();
        let id = client.address.clone();
        let new_wasm = BytesN::from_array(&env, &[2u8; 32]);

        let unlock_at = client.propose_upgrade(&admin, &new_wasm);
        assert_eq!(
            env.events().all(),
            vec![
                &env,
                (
                    id.clone(),
                    (symbol_short!("propose"), admin.clone()).into_val(&env),
                    (new_wasm.clone(), unlock_at).into_val(&env),
                ),
            ]
        );

        client.cancel_upgrade(&admin);
        assert_eq!(
            env.events().all(),
            vec![
                &env,
                (
                    id.clone(),
                    (symbol_short!("cancel"), admin.clone()).into_val(&env),
                    new_wasm.into_val(&env),
                ),
            ]
        );

        let new_admin = Address::generate(&env);
        client.set_admin(&admin, &new_admin);
        assert_eq!(
            env.events().all(),
            vec![
                &env,
                (
                    id,
                    (symbol_short!("set_adm"), admin).into_val(&env),
                    new_admin.into_val(&env),
                ),
            ]
        );
    }
}
