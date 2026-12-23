#![no_std]

pub mod upgrade;

pub use upgrade::{
    accept_admin, cancel_admin_transfer, cancel_upgrade, get_admin, get_pending_admin,
    get_pending_upgrade, init_admin, is_admin, propose_admin, propose_upgrade, set_admin, upgrade,
    AdminChanged, AdminTransferAccepted, AdminTransferCancelled, AdminTransferProposed,
    UpgradeCancelled, UpgradeDataKey, UpgradeError, UpgradeManager, UpgradeProposal,
    UpgradeProposed, Upgradeable, Upgraded, TIMELOCK_DELAY_SECONDS,
};
