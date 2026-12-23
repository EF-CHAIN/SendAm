#![no_std]
// `set_rate_signed` takes eight arguments, and so do the client functions generated for it.
// Changing that would change the contract's interface.
#![allow(clippy::too_many_arguments)]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, Bytes, BytesN,
    Env, Symbol, Vec,
};

/// Default maximum allowable age of price feeds (5 minutes = 300 seconds).
pub const DEFAULT_MAX_STALENESS_SECONDS: u64 = 300;

/// Permitted clock drift tolerance for timestamps slightly in the future (60 seconds).
pub const MAX_FUTURE_DRIFT_SECONDS: u64 = 60;

/// The most price publishers one asset pair may have. Five tolerates two bad feeds and keeps
/// the median a handful of comparisons.
pub const MAX_PUBLISHERS_PER_PAIR: u32 = 5;

/// How far a quote may sit from the median of the fresh quotes before it is left out:
/// 200 basis points, 2%. An admin can change it with `set_median_config`.
pub const DEFAULT_MAX_DEVIATION_BPS: u32 = 200;

/// How many agreeing fresh quotes a median needs. With one, a single publisher sets the
/// price, which is what the median exists to prevent.
pub const DEFAULT_MIN_PUBLISHERS: u32 = 2;

const BPS_DENOMINATOR: i128 = 10_000;
const QUOTE_TTL_THRESHOLD: u32 = 17_280;
const QUOTE_TTL_EXTEND_TO: u32 = 120_960;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum OracleError {
    /// Caller is not the authorized contract administrator.
    NotAdmin = 1,
    /// Contract is already initialized.
    AlreadyInitialized = 2,
    /// Contract is not initialized.
    NotInitialized = 3,
    /// Signer is not an authorized oracle feed signer.
    UnauthorizedSigner = 4,
    /// Price feed is stale (exceeds heartbeat/staleness threshold).
    PriceStale = 5,
    /// Provided timestamp is invalid (in the future or older than existing feed round).
    InvalidTimestamp = 6,
    /// Rate must be positive and non-zero.
    InvalidRate = 7,
    /// Price feed not found for the requested base/quote pair.
    RateNotFound = 8,
    /// Cryptographic signature verification failed.
    InvalidSignature = 9,
    /// Staleness threshold must be greater than zero.
    InvalidStalenessThreshold = 10,
    /// Caller is not a registered publisher for this asset pair.
    NotPublisher = 11,
    /// The pair already has `MAX_PUBLISHERS_PER_PAIR` publishers.
    TooManyPublishers = 12,
    /// The address is already a publisher for this pair.
    PublisherAlreadyAdded = 13,
    /// Fewer fresh quotes than the configured minimum: the rest are missing or too old.
    InsufficientQuotes = 14,
    /// The fresh quotes disagree by more than the allowed deviation, so no price is given.
    QuotesDiverge = 15,
    /// `max_age_secs` and `min_publishers` must be at least 1, `min_publishers` at most
    /// `MAX_PUBLISHERS_PER_PAIR`, and `max_deviation_bps` at most 10,000.
    InvalidMedianConfig = 16,
    /// A quote's `decimals` differs from the scale the pair's quotes already use.
    DecimalsMismatch = 17,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Admin,
    MaxStalenessSeconds,
    FeedSigner(Address),
    PubkeySigner(BytesN<32>),
    Rate(Symbol, Symbol),
    /// The publishers of one pair, at most `MAX_PUBLISHERS_PER_PAIR`.
    PairPublishers(Symbol, Symbol),
    /// One publisher's latest quote for one pair.
    Quote(Symbol, Symbol, Address),
    /// The decimal scale every quote of a pair uses, fixed by its first quote.
    PairDecimals(Symbol, Symbol),
    MedianConfig,
}

/// One publisher's latest price for a pair.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PublisherQuote {
    pub rate: i128,
    pub decimals: u32,
    /// When the publisher observed the price, in ledger seconds.
    pub timestamp: u64,
}

/// The guards a median is computed under.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MedianConfig {
    /// A quote older than this, by the ledger's clock, is not used.
    pub max_age_secs: u64,
    /// A quote further than this from the median of the fresh quotes is not used.
    pub max_deviation_bps: u32,
    /// How many quotes must survive both guards for a price to be given.
    pub min_publishers: u32,
}

/// A median price and what it was computed from.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MedianRate {
    pub rate: i128,
    pub decimals: u32,
    /// The oldest timestamp among the quotes used: the price is at least this fresh.
    pub timestamp: u64,
    /// Quotes that were fresh and within the deviation band.
    pub quotes_used: u32,
    /// Quotes left out because they were older than `max_age_secs`.
    pub stale: u32,
    /// Fresh quotes left out because they diverged from the rest.
    pub outliers: u32,
}

#[contractevent(topics = ["oracle", "pub_add"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PairPublisherAdded {
    #[topic]
    pub base: Symbol,
    #[topic]
    pub quote: Symbol,
    pub publisher: Address,
}

#[contractevent(topics = ["oracle", "pub_rem"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PairPublisherRemoved {
    #[topic]
    pub base: Symbol,
    #[topic]
    pub quote: Symbol,
    pub publisher: Address,
}

#[contractevent(topics = ["oracle", "quote"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuoteSubmitted {
    #[topic]
    pub base: Symbol,
    #[topic]
    pub quote: Symbol,
    pub publisher: Address,
    pub rate: i128,
    pub decimals: u32,
    pub timestamp: u64,
}

#[contractevent(topics = ["oracle", "med_cfg"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MedianConfigUpdated {
    pub max_age_secs: u64,
    pub max_deviation_bps: u32,
    pub min_publishers: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RateData {
    pub rate: i128,
    pub decimals: u32,
    pub timestamp: u64,
    pub round: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RateUpdate {
    pub base: Symbol,
    pub quote: Symbol,
    pub rate: i128,
    pub decimals: u32,
    pub timestamp: u64,
}

pub trait RateOracleTrait {
    /// Initialize Oracle with an admin and configurable maximum staleness threshold in seconds.
    fn init(env: Env, admin: Address, max_staleness_seconds: u64) -> Result<(), OracleError>;

    /// Retrieve the current administrator address.
    fn get_admin(env: Env) -> Result<Address, OracleError>;

    /// Transfer administrative authority (admin only).
    fn set_admin(env: Env, current_admin: Address, new_admin: Address) -> Result<(), OracleError>;

    /// Get the active maximum staleness threshold in seconds.
    fn get_max_staleness(env: Env) -> u64;

    /// Update the maximum staleness threshold in seconds (admin only).
    fn set_max_staleness(
        env: Env,
        admin: Address,
        max_staleness_seconds: u64,
    ) -> Result<(), OracleError>;

    /// Authorize a new feed signer address (admin only).
    fn add_feed_signer(env: Env, admin: Address, signer: Address) -> Result<(), OracleError>;

    /// Revoke an existing feed signer address (admin only).
    fn remove_feed_signer(env: Env, admin: Address, signer: Address) -> Result<(), OracleError>;

    /// Check if an address is an authorized feed signer.
    fn is_feed_signer(env: Env, signer: Address) -> bool;

    /// Authorize an Ed25519 public key as an off-chain feed signer (admin only).
    fn add_pubkey_signer(env: Env, admin: Address, pubkey: BytesN<32>) -> Result<(), OracleError>;

    /// Revoke an Ed25519 public key signer (admin only).
    fn remove_pubkey_signer(
        env: Env,
        admin: Address,
        pubkey: BytesN<32>,
    ) -> Result<(), OracleError>;

    /// Check if an Ed25519 public key is an authorized signer.
    fn is_pubkey_signer(env: Env, pubkey: BytesN<32>) -> bool;

    /// Update an exchange rate for a corridor (e.g. NGN/XLM, GHS/USDC).
    /// Requires signer.require_auth() and verifies signer authorization.
    /// Disallows stale or backwards-moving timestamps.
    fn set_rate(
        env: Env,
        signer: Address,
        base: Symbol,
        quote: Symbol,
        rate: i128,
        decimals: u32,
        timestamp: u64,
    ) -> Result<(), OracleError>;

    /// Batch update multiple exchange rates in one transaction.
    fn set_rates(env: Env, signer: Address, updates: Vec<RateUpdate>) -> Result<(), OracleError>;

    /// Update rate with an off-chain Ed25519 signature over serialized payload bytes.
    fn set_rate_signed(
        env: Env,
        pubkey: BytesN<32>,
        base: Symbol,
        quote: Symbol,
        rate: i128,
        decimals: u32,
        timestamp: u64,
        signature: BytesN<64>,
    ) -> Result<(), OracleError>;

    /// Retrieve the current rate for a corridor pair.
    /// Rejects stale prices older than the configured heartbeat threshold.
    fn get_rate(env: Env, base: Symbol, quote: Symbol) -> Result<i128, OracleError>;

    /// Retrieve full rate metadata (rate, decimals, timestamp, round).
    /// Rejects stale prices older than the configured heartbeat threshold.
    fn get_rate_data(env: Env, base: Symbol, quote: Symbol) -> Result<RateData, OracleError>;

    /// Retrieve full rate metadata without staleness enforcement (useful for historical review).
    fn get_rate_data_unchecked(
        env: Env,
        base: Symbol,
        quote: Symbol,
    ) -> Result<RateData, OracleError>;
}

// The events below keep the topics and data the contract has always published: topics
// `(name, admin)` with one value as data, and for a rate update topics
// `("rate_upd", base, quote)` with data `(rate, decimals, timestamp)`.

#[contractevent(topics = ["init"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleInitialized {
    #[topic]
    pub admin: Address,
    pub max_staleness_seconds: u64,
}

#[contractevent(topics = ["set_adm"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminChanged {
    #[topic]
    pub admin: Address,
    pub new_admin: Address,
}

#[contractevent(topics = ["cfg_stale"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StalenessConfigured {
    #[topic]
    pub admin: Address,
    pub max_staleness_seconds: u64,
}

#[contractevent(topics = ["add_sgn"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeedSignerAdded {
    #[topic]
    pub admin: Address,
    pub signer: Address,
}

#[contractevent(topics = ["rem_sgn"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeedSignerRemoved {
    #[topic]
    pub admin: Address,
    pub signer: Address,
}

#[contractevent(topics = ["add_pk"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PubkeySignerAdded {
    #[topic]
    pub admin: Address,
    pub pubkey: BytesN<32>,
}

#[contractevent(topics = ["rem_pk"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PubkeySignerRemoved {
    #[topic]
    pub admin: Address,
    pub pubkey: BytesN<32>,
}

#[contractevent(topics = ["rate_upd"], data_format = "vec")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RateUpdated {
    #[topic]
    pub base: Symbol,
    #[topic]
    pub quote: Symbol,
    pub rate: i128,
    pub decimals: u32,
    pub timestamp: u64,
}

#[contract]
pub struct RateOracle;

#[contractimpl]
impl RateOracleTrait for RateOracle {
    fn init(env: Env, admin: Address, max_staleness_seconds: u64) -> Result<(), OracleError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(OracleError::AlreadyInitialized);
        }
        if max_staleness_seconds == 0 {
            return Err(OracleError::InvalidStalenessThreshold);
        }

        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::MaxStalenessSeconds, &max_staleness_seconds);

        OracleInitialized {
            admin: admin.clone(),
            max_staleness_seconds,
        }
        .publish(&env);

        Ok(())
    }

    fn get_admin(env: Env) -> Result<Address, OracleError> {
        env.storage()
            .instance()
            .get::<_, Address>(&DataKey::Admin)
            .ok_or(OracleError::NotInitialized)
    }

    fn set_admin(env: Env, current_admin: Address, new_admin: Address) -> Result<(), OracleError> {
        current_admin.require_auth();
        let admin = Self::get_admin(env.clone())?;
        if admin != current_admin {
            return Err(OracleError::NotAdmin);
        }

        env.storage().instance().set(&DataKey::Admin, &new_admin);
        AdminChanged {
            admin: current_admin,
            new_admin,
        }
        .publish(&env);
        Ok(())
    }

    fn get_max_staleness(env: Env) -> u64 {
        env.storage()
            .instance()
            .get::<_, u64>(&DataKey::MaxStalenessSeconds)
            .unwrap_or(DEFAULT_MAX_STALENESS_SECONDS)
    }

    fn set_max_staleness(
        env: Env,
        admin: Address,
        max_staleness_seconds: u64,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        let active_admin = Self::get_admin(env.clone())?;
        if active_admin != admin {
            return Err(OracleError::NotAdmin);
        }
        if max_staleness_seconds == 0 {
            return Err(OracleError::InvalidStalenessThreshold);
        }

        env.storage()
            .instance()
            .set(&DataKey::MaxStalenessSeconds, &max_staleness_seconds);

        StalenessConfigured {
            admin,
            max_staleness_seconds,
        }
        .publish(&env);
        Ok(())
    }

    fn add_feed_signer(env: Env, admin: Address, signer: Address) -> Result<(), OracleError> {
        admin.require_auth();
        let active_admin = Self::get_admin(env.clone())?;
        if active_admin != admin {
            return Err(OracleError::NotAdmin);
        }

        env.storage()
            .instance()
            .set(&DataKey::FeedSigner(signer.clone()), &true);

        FeedSignerAdded { admin, signer }.publish(&env);
        Ok(())
    }

    fn remove_feed_signer(env: Env, admin: Address, signer: Address) -> Result<(), OracleError> {
        admin.require_auth();
        let active_admin = Self::get_admin(env.clone())?;
        if active_admin != admin {
            return Err(OracleError::NotAdmin);
        }

        env.storage()
            .instance()
            .remove(&DataKey::FeedSigner(signer.clone()));

        FeedSignerRemoved { admin, signer }.publish(&env);
        Ok(())
    }

    fn is_feed_signer(env: Env, signer: Address) -> bool {
        env.storage()
            .instance()
            .get::<_, bool>(&DataKey::FeedSigner(signer))
            .unwrap_or(false)
    }

    fn add_pubkey_signer(env: Env, admin: Address, pubkey: BytesN<32>) -> Result<(), OracleError> {
        admin.require_auth();
        let active_admin = Self::get_admin(env.clone())?;
        if active_admin != admin {
            return Err(OracleError::NotAdmin);
        }

        env.storage()
            .instance()
            .set(&DataKey::PubkeySigner(pubkey.clone()), &true);

        PubkeySignerAdded { admin, pubkey }.publish(&env);
        Ok(())
    }

    fn remove_pubkey_signer(
        env: Env,
        admin: Address,
        pubkey: BytesN<32>,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        let active_admin = Self::get_admin(env.clone())?;
        if active_admin != admin {
            return Err(OracleError::NotAdmin);
        }

        env.storage()
            .instance()
            .remove(&DataKey::PubkeySigner(pubkey.clone()));

        PubkeySignerRemoved { admin, pubkey }.publish(&env);
        Ok(())
    }

    fn is_pubkey_signer(env: Env, pubkey: BytesN<32>) -> bool {
        env.storage()
            .instance()
            .get::<_, bool>(&DataKey::PubkeySigner(pubkey))
            .unwrap_or(false)
    }

    fn set_rate(
        env: Env,
        signer: Address,
        base: Symbol,
        quote: Symbol,
        rate: i128,
        decimals: u32,
        timestamp: u64,
    ) -> Result<(), OracleError> {
        signer.require_auth();
        if !Self::is_feed_signer(env.clone(), signer.clone()) {
            return Err(OracleError::UnauthorizedSigner);
        }

        Self::apply_rate_update(&env, base, quote, rate, decimals, timestamp)
    }

    fn set_rates(env: Env, signer: Address, updates: Vec<RateUpdate>) -> Result<(), OracleError> {
        signer.require_auth();
        if !Self::is_feed_signer(env.clone(), signer.clone()) {
            return Err(OracleError::UnauthorizedSigner);
        }

        for i in 0..updates.len() {
            let u = updates.get(i).unwrap();
            Self::apply_rate_update(&env, u.base, u.quote, u.rate, u.decimals, u.timestamp)?;
        }

        Ok(())
    }

    fn set_rate_signed(
        env: Env,
        pubkey: BytesN<32>,
        base: Symbol,
        quote: Symbol,
        rate: i128,
        decimals: u32,
        timestamp: u64,
        signature: BytesN<64>,
    ) -> Result<(), OracleError> {
        if !Self::is_pubkey_signer(env.clone(), pubkey.clone()) {
            return Err(OracleError::UnauthorizedSigner);
        }

        // Construct standardized payload message for signing verification
        // Format: [base (Symbol), quote (Symbol), rate (i128), decimals (u32), timestamp (u64)]
        let mut msg = Bytes::new(&env);
        // Serialize parameters deterministically
        let base_val = base.to_val();
        let quote_val = quote.to_val();
        msg.append(&Bytes::from_array(
            &env,
            &base_val.get_payload().to_be_bytes(),
        ));
        msg.append(&Bytes::from_array(
            &env,
            &quote_val.get_payload().to_be_bytes(),
        ));
        msg.append(&Bytes::from_array(&env, &rate.to_be_bytes()));
        msg.append(&Bytes::from_array(&env, &decimals.to_be_bytes()));
        msg.append(&Bytes::from_array(&env, &timestamp.to_be_bytes()));

        // Verify ed25519 signature
        env.crypto().ed25519_verify(&pubkey, &msg, &signature);

        Self::apply_rate_update(&env, base, quote, rate, decimals, timestamp)
    }

    fn get_rate(env: Env, base: Symbol, quote: Symbol) -> Result<i128, OracleError> {
        let rate_data = Self::get_rate_data(env, base, quote)?;
        Ok(rate_data.rate)
    }

    fn get_rate_data(env: Env, base: Symbol, quote: Symbol) -> Result<RateData, OracleError> {
        let rate_data = Self::get_rate_data_unchecked(env.clone(), base, quote)?;

        let now = env.ledger().timestamp();
        let max_staleness = Self::get_max_staleness(env);

        if now > rate_data.timestamp && (now - rate_data.timestamp) > max_staleness {
            return Err(OracleError::PriceStale);
        }

        Ok(rate_data)
    }

    fn get_rate_data_unchecked(
        env: Env,
        base: Symbol,
        quote: Symbol,
    ) -> Result<RateData, OracleError> {
        let key = DataKey::Rate(base, quote);
        env.storage()
            .instance()
            .get::<_, RateData>(&key)
            .ok_or(OracleError::RateNotFound)
    }
}

impl RateOracle {
    /// Internal validation and storage routine for a validated price update.
    fn apply_rate_update(
        env: &Env,
        base: Symbol,
        quote: Symbol,
        rate: i128,
        decimals: u32,
        timestamp: u64,
    ) -> Result<(), OracleError> {
        if rate <= 0 {
            return Err(OracleError::InvalidRate);
        }

        let now = env.ledger().timestamp();
        let max_staleness = Self::get_max_staleness(env.clone());

        // Validate timestamp boundaries
        if timestamp > now + MAX_FUTURE_DRIFT_SECONDS {
            return Err(OracleError::InvalidTimestamp);
        }
        if now > timestamp && (now - timestamp) > max_staleness {
            return Err(OracleError::PriceStale);
        }

        let key = DataKey::Rate(base.clone(), quote.clone());
        let current = env.storage().instance().get::<_, RateData>(&key);

        let round = match current {
            Some(ref existing) => {
                // Must be newer than or equal to previous round timestamp
                if timestamp < existing.timestamp {
                    return Err(OracleError::InvalidTimestamp);
                }
                existing.round + 1
            }
            None => 1,
        };

        let new_data = RateData {
            rate,
            decimals,
            timestamp,
            round,
        };

        env.storage().instance().set(&key, &new_data);

        // Emit rate update event
        RateUpdated {
            base,
            quote,
            rate,
            decimals,
            timestamp,
        }
        .publish(env);

        Ok(())
    }
}

/// Multi-feed median pricing (#1094).
///
/// The single-feed path above (`set_rate` / `get_rate`) trusts whichever authorized signer
/// wrote last. A settlement that reads it inherits two risks: the feed stops and the price goes
/// stale, or one publisher is compromised and posts a spike. Here each pair has up to
/// `MAX_PUBLISHERS_PER_PAIR` publishers that each keep their own latest quote, and
/// `get_median_rate` gives a price only when enough of them are both fresh and in agreement.
///
/// Staleness is always judged from `env.ledger().timestamp()` against the quote's own
/// timestamp, never from whether its storage entry is still alive: an entry's TTL says when it
/// may be archived, not when the price was observed.
#[contractimpl]
impl RateOracle {
    /// The guards a median is computed under. Until an admin sets them: the contract's
    /// staleness threshold, `DEFAULT_MAX_DEVIATION_BPS` and `DEFAULT_MIN_PUBLISHERS`.
    pub fn get_median_config(env: Env) -> MedianConfig {
        env.storage()
            .instance()
            .get::<_, MedianConfig>(&DataKey::MedianConfig)
            .unwrap_or(MedianConfig {
                max_age_secs: Self::get_max_staleness(env.clone()),
                max_deviation_bps: DEFAULT_MAX_DEVIATION_BPS,
                min_publishers: DEFAULT_MIN_PUBLISHERS,
            })
    }

    /// Set the median guards (admin only).
    pub fn set_median_config(
        env: Env,
        admin: Address,
        max_age_secs: u64,
        max_deviation_bps: u32,
        min_publishers: u32,
    ) -> Result<(), OracleError> {
        Self::require_admin(&env, &admin)?;
        if max_age_secs == 0
            || min_publishers == 0
            || min_publishers > MAX_PUBLISHERS_PER_PAIR
            || i128::from(max_deviation_bps) > BPS_DENOMINATOR
        {
            return Err(OracleError::InvalidMedianConfig);
        }

        env.storage().instance().set(
            &DataKey::MedianConfig,
            &MedianConfig {
                max_age_secs,
                max_deviation_bps,
                min_publishers,
            },
        );
        MedianConfigUpdated {
            max_age_secs,
            max_deviation_bps,
            min_publishers,
        }
        .publish(&env);
        Ok(())
    }

    /// Authorize `publisher` to quote one pair (admin only). A pair has at most
    /// `MAX_PUBLISHERS_PER_PAIR` publishers.
    pub fn add_pair_publisher(
        env: Env,
        admin: Address,
        base: Symbol,
        quote: Symbol,
        publisher: Address,
    ) -> Result<(), OracleError> {
        Self::require_admin(&env, &admin)?;

        let key = DataKey::PairPublishers(base.clone(), quote.clone());
        let mut publishers = Self::get_pair_publishers(env.clone(), base.clone(), quote.clone());
        if publishers.contains(&publisher) {
            return Err(OracleError::PublisherAlreadyAdded);
        }
        if publishers.len() >= MAX_PUBLISHERS_PER_PAIR {
            return Err(OracleError::TooManyPublishers);
        }
        publishers.push_back(publisher.clone());
        env.storage().instance().set(&key, &publishers);

        PairPublisherAdded {
            base,
            quote,
            publisher,
        }
        .publish(&env);
        Ok(())
    }

    /// Remove a publisher from a pair (admin only). Its quote is deleted with it, so a removed
    /// publisher's last price cannot keep counting toward the median.
    pub fn remove_pair_publisher(
        env: Env,
        admin: Address,
        base: Symbol,
        quote: Symbol,
        publisher: Address,
    ) -> Result<(), OracleError> {
        Self::require_admin(&env, &admin)?;

        let key = DataKey::PairPublishers(base.clone(), quote.clone());
        let publishers = Self::get_pair_publishers(env.clone(), base.clone(), quote.clone());
        let mut remaining = Vec::new(&env);
        let mut found = false;
        for p in publishers.iter() {
            if p == publisher {
                found = true;
            } else {
                remaining.push_back(p);
            }
        }
        if !found {
            return Err(OracleError::NotPublisher);
        }
        env.storage().instance().set(&key, &remaining);
        env.storage().persistent().remove(&DataKey::Quote(
            base.clone(),
            quote.clone(),
            publisher.clone(),
        ));

        PairPublisherRemoved {
            base,
            quote,
            publisher,
        }
        .publish(&env);
        Ok(())
    }

    /// The publishers of a pair, in the order they were added.
    pub fn get_pair_publishers(env: Env, base: Symbol, quote: Symbol) -> Vec<Address> {
        env.storage()
            .instance()
            .get::<_, Vec<Address>>(&DataKey::PairPublishers(base, quote))
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// A publisher posts its latest price for a pair.
    ///
    /// Refused when the caller is not a publisher of the pair, the rate is not positive, the
    /// timestamp is in the future beyond the drift allowance, already older than
    /// `max_age_secs`, or older than the publisher's own previous quote. Every quote of a pair
    /// must use the same `decimals`, fixed by the pair's first quote, so the median never
    /// compares numbers on different scales.
    pub fn submit_quote(
        env: Env,
        publisher: Address,
        base: Symbol,
        quote: Symbol,
        rate: i128,
        decimals: u32,
        timestamp: u64,
    ) -> Result<(), OracleError> {
        publisher.require_auth();
        if !Self::get_pair_publishers(env.clone(), base.clone(), quote.clone()).contains(&publisher)
        {
            return Err(OracleError::NotPublisher);
        }
        if rate <= 0 {
            return Err(OracleError::InvalidRate);
        }

        let now = env.ledger().timestamp();
        let config = Self::get_median_config(env.clone());
        if timestamp > now.saturating_add(MAX_FUTURE_DRIFT_SECONDS) {
            return Err(OracleError::InvalidTimestamp);
        }
        if now.saturating_sub(timestamp) > config.max_age_secs {
            return Err(OracleError::PriceStale);
        }

        let decimals_key = DataKey::PairDecimals(base.clone(), quote.clone());
        match env.storage().instance().get::<_, u32>(&decimals_key) {
            Some(expected) if expected != decimals => return Err(OracleError::DecimalsMismatch),
            Some(_) => {}
            None => env.storage().instance().set(&decimals_key, &decimals),
        }

        let key = DataKey::Quote(base.clone(), quote.clone(), publisher.clone());
        if let Some(previous) = env.storage().persistent().get::<_, PublisherQuote>(&key) {
            if timestamp < previous.timestamp {
                return Err(OracleError::InvalidTimestamp);
            }
        }
        env.storage().persistent().set(
            &key,
            &PublisherQuote {
                rate,
                decimals,
                timestamp,
            },
        );
        // Keeps the entry alive. It says nothing about whether the price is still current.
        env.storage()
            .persistent()
            .extend_ttl(&key, QUOTE_TTL_THRESHOLD, QUOTE_TTL_EXTEND_TO);

        QuoteSubmitted {
            base,
            quote,
            publisher,
            rate,
            decimals,
            timestamp,
        }
        .publish(&env);
        Ok(())
    }

    /// One publisher's latest quote for a pair, whatever its age.
    pub fn get_publisher_quote(
        env: Env,
        base: Symbol,
        quote: Symbol,
        publisher: Address,
    ) -> Option<PublisherQuote> {
        env.storage()
            .persistent()
            .get::<_, PublisherQuote>(&DataKey::Quote(base, quote, publisher))
    }

    /// The median price of a pair.
    ///
    /// 1. Quotes older than `max_age_secs` by the ledger's clock are left out.
    /// 2. The median of what is left is taken, and every quote further than
    ///    `max_deviation_bps` from it is left out as an outlier.
    /// 3. The median of the survivors is the price.
    ///
    /// Fewer than `min_publishers` fresh quotes is `InsufficientQuotes`. Fewer than
    /// `min_publishers` survivors is `QuotesDiverge`: the publishers do not agree, and no
    /// price is better than a wrong one. With an even number of survivors the two middle values
    /// are averaged, rounding down.
    pub fn get_median_rate(
        env: Env,
        base: Symbol,
        quote: Symbol,
    ) -> Result<MedianRate, OracleError> {
        let publishers = Self::get_pair_publishers(env.clone(), base.clone(), quote.clone());
        if publishers.is_empty() {
            return Err(OracleError::RateNotFound);
        }
        let config = Self::get_median_config(env.clone());
        let now = env.ledger().timestamp();

        // At most MAX_PUBLISHERS_PER_PAIR quotes, so fixed arrays do.
        let mut rates = [0i128; MAX_PUBLISHERS_PER_PAIR as usize];
        let mut times = [0u64; MAX_PUBLISHERS_PER_PAIR as usize];
        let mut fresh = 0usize;
        let mut stale = 0u32;
        let mut decimals = 0u32;
        for publisher in publishers.iter() {
            let key = DataKey::Quote(base.clone(), quote.clone(), publisher);
            let Some(q) = env.storage().persistent().get::<_, PublisherQuote>(&key) else {
                continue;
            };
            if now.saturating_sub(q.timestamp) > config.max_age_secs {
                stale += 1;
                continue;
            }
            rates[fresh] = q.rate;
            times[fresh] = q.timestamp;
            decimals = q.decimals;
            fresh += 1;
        }
        if (fresh as u32) < config.min_publishers {
            return Err(OracleError::InsufficientQuotes);
        }

        let reference = median_of(&rates[..fresh]);
        let mut kept = [0i128; MAX_PUBLISHERS_PER_PAIR as usize];
        let mut used = 0usize;
        let mut oldest = u64::MAX;
        for i in 0..fresh {
            if within_deviation(rates[i], reference, config.max_deviation_bps) {
                kept[used] = rates[i];
                used += 1;
                if times[i] < oldest {
                    oldest = times[i];
                }
            }
        }
        if (used as u32) < config.min_publishers {
            return Err(OracleError::QuotesDiverge);
        }

        Ok(MedianRate {
            rate: median_of(&kept[..used]),
            decimals,
            timestamp: oldest,
            quotes_used: used as u32,
            stale,
            outliers: (fresh - used) as u32,
        })
    }

    fn require_admin(env: &Env, admin: &Address) -> Result<(), OracleError> {
        admin.require_auth();
        let active = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::Admin)
            .ok_or(OracleError::NotInitialized)?;
        if &active != admin {
            return Err(OracleError::NotAdmin);
        }
        Ok(())
    }
}

/// The median of up to `MAX_PUBLISHERS_PER_PAIR` positive values. An even count averages the
/// two middle values, rounding down. `values` must not be empty.
fn median_of(values: &[i128]) -> i128 {
    let mut sorted = [0i128; MAX_PUBLISHERS_PER_PAIR as usize];
    let n = values.len();
    sorted[..n].copy_from_slice(values);
    // Insertion sort: five elements at most.
    for i in 1..n {
        let mut j = i;
        while j > 0 && sorted[j - 1] > sorted[j] {
            sorted.swap(j - 1, j);
            j -= 1;
        }
    }
    if n % 2 == 1 {
        sorted[n / 2]
    } else {
        // Halve each before adding, so two large rates cannot overflow the sum.
        let (a, b) = (sorted[n / 2 - 1], sorted[n / 2]);
        a / 2 + b / 2 + (a % 2 + b % 2) / 2
    }
}

/// Whether `rate` is within `max_deviation_bps` of `reference`, both positive. On the
/// boundary counts as within. Arithmetic that would overflow is treated as out of band.
fn within_deviation(rate: i128, reference: i128, max_deviation_bps: u32) -> bool {
    let distance = if rate > reference {
        rate - reference
    } else {
        reference - rate
    };
    match (
        distance.checked_mul(BPS_DENOMINATOR),
        reference.checked_mul(i128::from(max_deviation_bps)),
    ) {
        (Some(scaled_distance), Some(allowed)) => scaled_distance <= allowed,
        _ => false,
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        symbol_short,
        testutils::{Address as _, Events, Ledger},
        vec, Address, Env, Event as _, IntoVal, Symbol,
    };

    fn setup_oracle() -> (Env, Address, Address, RateOracleClient<'static>) {
        let env = Env::default();
        env.mock_all_auths();

        let contract_id = env.register(RateOracle, ());
        let client = RateOracleClient::new(&env, &contract_id);

        let admin = Address::generate(&env);
        let signer = Address::generate(&env);

        client.init(&admin, &300); // 300 seconds (5 minutes) staleness
        client.add_feed_signer(&admin, &signer);

        (env, admin, signer, client)
    }

    #[test]
    fn test_initialization() {
        let (env, admin, _, client) = setup_oracle();
        assert_eq!(client.get_admin(), admin);
        assert_eq!(client.get_max_staleness(), 300);

        let duplicate_admin = Address::generate(&env);
        let res = client.try_init(&duplicate_admin, &300);
        assert!(res.is_err());
    }

    #[test]
    fn test_signer_management() {
        let (env, admin, signer, client) = setup_oracle();
        assert!(client.is_feed_signer(&signer));

        let random_user = Address::generate(&env);
        assert!(!client.is_feed_signer(&random_user));

        // Admin removes signer
        client.remove_feed_signer(&admin, &signer);
        assert!(!client.is_feed_signer(&signer));

        // Non-admin cannot add signer
        let res = client.try_add_feed_signer(&random_user, &signer);
        assert!(res.is_err());
    }

    #[test]
    fn test_set_and_get_rate_for_ngn_xlm_and_ghs_usdc() {
        let (env, _, signer, client) = setup_oracle();
        let now = 1_000_000u64;
        env.ledger().set_timestamp(now);

        let ngn = Symbol::new(&env, "NGN");
        let xlm = Symbol::new(&env, "XLM");
        let ghs = Symbol::new(&env, "GHS");
        let usdc = Symbol::new(&env, "USDC");

        // 1. Set NGN/XLM rate: 15.5000000 XLM per 1000 NGN (scaled 7 decimals)
        let ngn_xlm_rate = 15_500_000i128;
        client.set_rate(&signer, &ngn, &xlm, &ngn_xlm_rate, &7, &now);

        let fetched_ngn_xlm = client.get_rate(&ngn, &xlm);
        assert_eq!(fetched_ngn_xlm, ngn_xlm_rate);

        // 2. Set GHS/USDC rate: 15.7500 USDC per GHS (scaled 4 decimals = 157,500)
        let ghs_usdc_rate = 157_500i128;
        client.set_rate(&signer, &ghs, &usdc, &ghs_usdc_rate, &4, &now);

        let fetched_ghs_usdc = client.get_rate(&ghs, &usdc);
        assert_eq!(fetched_ghs_usdc, ghs_usdc_rate);

        // Verify metadata
        let metadata = client.get_rate_data(&ghs, &usdc);
        assert_eq!(metadata.rate, ghs_usdc_rate);
        assert_eq!(metadata.decimals, 4);
        assert_eq!(metadata.timestamp, now);
        assert_eq!(metadata.round, 1);
    }

    #[test]
    fn test_unauthorized_signer_rejected() {
        let (env, _, _, client) = setup_oracle();
        let attacker = Address::generate(&env);
        let now = 1_000_000u64;
        env.ledger().set_timestamp(now);

        let ngn = Symbol::new(&env, "NGN");
        let xlm = Symbol::new(&env, "XLM");

        let res = client.try_set_rate(&attacker, &ngn, &xlm, &10_000_000i128, &7, &now);
        assert_eq!(res, Err(Ok(OracleError::UnauthorizedSigner)));
    }

    #[test]
    fn test_stale_price_disallowed_after_heartbeat() {
        let (env, _, signer, client) = setup_oracle();
        let start_time = 1_000_000u64;
        env.ledger().set_timestamp(start_time);

        let ngn = Symbol::new(&env, "NGN");
        let xlm = Symbol::new(&env, "XLM");

        // Post fresh price at start_time
        client.set_rate(&signer, &ngn, &xlm, &15_000_000i128, &7, &start_time);

        // 4 minutes later (240s <= 300s): price is still valid
        env.ledger().set_timestamp(start_time + 240);
        assert_eq!(client.get_rate(&ngn, &xlm), 15_000_000i128);

        // 5 minutes and 1 second later (301s > 300s): price is STALE
        env.ledger().set_timestamp(start_time + 301);
        let stale_res = client.try_get_rate(&ngn, &xlm);
        assert_eq!(stale_res, Err(Ok(OracleError::PriceStale)));

        // get_rate_data_unchecked still permits historical inspection
        let historical = client.get_rate_data_unchecked(&ngn, &xlm);
        assert_eq!(historical.rate, 15_000_000i128);
    }

    #[test]
    fn test_posting_stale_price_rejected() {
        let (env, _, signer, client) = setup_oracle();
        let now = 1_000_000u64;
        env.ledger().set_timestamp(now);

        let ngn = Symbol::new(&env, "NGN");
        let xlm = Symbol::new(&env, "XLM");

        // Attempting to post a price with timestamp older than 300s
        let old_time = now - 350;
        let res = client.try_set_rate(&signer, &ngn, &xlm, &15_000_000i128, &7, &old_time);
        assert_eq!(res, Err(Ok(OracleError::PriceStale)));
    }

    #[test]
    fn test_configurable_staleness_threshold() {
        let (env, admin, signer, client) = setup_oracle();
        let start_time = 1_000_000u64;
        env.ledger().set_timestamp(start_time);

        let ngn = Symbol::new(&env, "NGN");
        let xlm = Symbol::new(&env, "XLM");
        client.set_rate(&signer, &ngn, &xlm, &15_000_000i128, &7, &start_time);

        // Advance 400 seconds (stale under 300s default)
        env.ledger().set_timestamp(start_time + 400);
        assert_eq!(
            client.try_get_rate(&ngn, &xlm),
            Err(Ok(OracleError::PriceStale))
        );

        // Admin widens threshold to 600s (10 minutes)
        client.set_max_staleness(&admin, &600);
        assert_eq!(client.get_max_staleness(), 600);

        // Price is now accepted
        assert_eq!(client.get_rate(&ngn, &xlm), 15_000_000i128);
    }

    #[test]
    fn test_batch_set_rates() {
        let (env, _, signer, client) = setup_oracle();
        let now = 1_000_000u64;
        env.ledger().set_timestamp(now);

        let ngn = Symbol::new(&env, "NGN");
        let xlm = Symbol::new(&env, "XLM");
        let ghs = Symbol::new(&env, "GHS");
        let usdc = Symbol::new(&env, "USDC");

        let updates = vec![
            &env,
            RateUpdate {
                base: ngn.clone(),
                quote: xlm.clone(),
                rate: 15_000_000,
                decimals: 7,
                timestamp: now,
            },
            RateUpdate {
                base: ghs.clone(),
                quote: usdc.clone(),
                rate: 155_000,
                decimals: 4,
                timestamp: now,
            },
        ];

        client.set_rates(&signer, &updates);

        assert_eq!(client.get_rate(&ngn, &xlm), 15_000_000);
        assert_eq!(client.get_rate(&ghs, &usdc), 155_000);
    }

    #[test]
    fn test_rate_not_found() {
        let (env, _, _, client) = setup_oracle();
        let eur = Symbol::new(&env, "EUR");
        let jpy = Symbol::new(&env, "JPY");

        assert_eq!(
            client.try_get_rate(&eur, &jpy),
            Err(Ok(OracleError::RateNotFound))
        );
    }

    // --- #1094: multi-feed median with staleness and deviation guards ---

    const NOW: u64 = 1_000_000;
    const DECIMALS: u32 = 7;
    /// One whole unit at 7 decimals.
    const UNIT: i128 = 10_000_000;

    struct Feeds {
        env: Env,
        id: Address,
        admin: Address,
        base: Symbol,
        quote: Symbol,
        publishers: std::vec::Vec<Address>,
    }

    extern crate std;

    impl Feeds {
        /// An oracle with `count` publishers on NGN/USDC, staleness 300 s, at ledger time NOW.
        fn new(count: usize) -> Self {
            let env = Env::default();
            env.mock_all_auths();
            env.ledger().set_timestamp(NOW);
            let id = env.register(RateOracle, ());
            let client = RateOracleClient::new(&env, &id);
            let admin = Address::generate(&env);
            client.init(&admin, &300);
            let base = Symbol::new(&env, "NGN");
            let quote = Symbol::new(&env, "USDC");
            let mut publishers = std::vec::Vec::new();
            for _ in 0..count {
                let p = Address::generate(&env);
                client.add_pair_publisher(&admin, &base, &quote, &p);
                publishers.push(p);
            }
            Self {
                env,
                id,
                admin,
                base,
                quote,
                publishers,
            }
        }

        fn client(&self) -> RateOracleClient<'_> {
            RateOracleClient::new(&self.env, &self.id)
        }

        /// Publisher `i` quotes `rate`, observed `age` seconds before the current ledger time.
        fn post(&self, i: usize, rate: i128, age: u64) {
            let at = self.env.ledger().timestamp() - age;
            self.client().submit_quote(
                &self.publishers[i],
                &self.base,
                &self.quote,
                &rate,
                &DECIMALS,
                &at,
            );
        }

        fn median(&self) -> Result<MedianRate, OracleError> {
            match self.client().try_get_median_rate(&self.base, &self.quote) {
                Ok(Ok(m)) => Ok(m),
                Err(Ok(e)) => Err(e),
                other => panic!("unexpected result: {:?}", other),
            }
        }

        fn advance(&self, secs: u64) {
            self.env
                .ledger()
                .set_timestamp(self.env.ledger().timestamp() + secs);
        }
    }

    #[test]
    fn test_median_of_three_agreeing_publishers() {
        let f = Feeds::new(3);
        f.post(0, 1_600 * UNIT, 10);
        f.post(1, 1_602 * UNIT, 20);
        f.post(2, 1_601 * UNIT, 5);

        assert_eq!(
            f.median(),
            Ok(MedianRate {
                rate: 1_601 * UNIT,
                decimals: DECIMALS,
                // The oldest quote used.
                timestamp: NOW - 20,
                quotes_used: 3,
                stale: 0,
                outliers: 0,
            })
        );
    }

    #[test]
    fn test_one_of_three_stale_publisher_is_left_out() {
        let f = Feeds::new(3);
        // All three quote while fresh; the third then stops publishing.
        f.post(2, 1_900 * UNIT, 0);
        f.advance(200);
        f.post(0, 1_600 * UNIT, 0);
        f.post(1, 1_604 * UNIT, 0);
        f.advance(101); // the third quote is now 301 s old; the limit is 300

        let median = f.median().unwrap();
        // The stale quote would have been the highest. The price comes from the two fresh ones.
        assert_eq!(median.rate, 1_602 * UNIT);
        assert_eq!(median.quotes_used, 2);
        assert_eq!(median.stale, 1);
        assert_eq!(median.outliers, 0);
    }

    #[test]
    fn test_staleness_boundary_is_exact_and_uses_the_ledger_clock() {
        let f = Feeds::new(3);
        f.post(0, 100, 0);
        f.post(1, 100, 0);
        f.post(2, 100, 0);

        // Exactly max_age_secs old: still fresh.
        f.advance(300);
        assert_eq!(f.median().unwrap().quotes_used, 3);
        // One second more: all three are stale, though their storage entries are very much alive.
        f.advance(1);
        assert_eq!(f.median(), Err(OracleError::InsufficientQuotes));
        for p in &f.publishers {
            assert!(f
                .client()
                .get_publisher_quote(&f.base, &f.quote, p)
                .is_some());
        }
    }

    #[test]
    fn test_outlier_publisher_is_left_out() {
        let f = Feeds::new(3);
        f.post(0, 1_600 * UNIT, 0);
        f.post(1, 1_601 * UNIT, 0);
        // A compromised feed posts a 25% spike.
        f.post(2, 2_000 * UNIT, 0);

        let median = f.median().unwrap();
        // Without the guard the median of three would still be 1601; the point is that the
        // spike does not count, so with one more bad feed it could not drag the price either.
        assert_eq!(median.rate, 1_600 * UNIT + UNIT / 2);
        assert_eq!(median.quotes_used, 2);
        assert_eq!(median.outliers, 1);
        assert_eq!(median.stale, 0);
    }

    #[test]
    fn test_outlier_below_is_left_out_too() {
        let f = Feeds::new(5);
        f.post(0, 1_000, 0);
        f.post(1, 1_001, 0);
        f.post(2, 1_002, 0);
        f.post(3, 1_003, 0);
        f.post(4, 500, 0);

        let median = f.median().unwrap();
        // Median of the five is 1001; 500 is 50% away. Survivors: 1000, 1001, 1002, 1003.
        assert_eq!(median.rate, 1_001);
        assert_eq!(median.quotes_used, 4);
        assert_eq!(median.outliers, 1);
    }

    #[test]
    fn test_full_divergence_is_rejected() {
        let f = Feeds::new(3);
        f.post(0, 1_000 * UNIT, 0);
        f.post(1, 1_500 * UNIT, 0);
        f.post(2, 2_000 * UNIT, 0);

        // Only the middle quote is within 2% of the median, and one quote is not agreement.
        assert_eq!(f.median(), Err(OracleError::QuotesDiverge));
    }

    #[test]
    fn test_two_publishers_that_disagree_give_no_price() {
        let f = Feeds::new(2);
        f.post(0, 1_000, 0);
        f.post(1, 1_100, 0);
        // The midpoint is 1050; each is about 4.8% from it.
        assert_eq!(f.median(), Err(OracleError::QuotesDiverge));
    }

    #[test]
    fn test_deviation_boundary_is_inclusive() {
        // Two quotes, so the reference is their midpoint and both sit the same distance from it.
        let f = Feeds::new(2);
        // Midpoint 10_000; each quote is exactly 200 bps away.
        f.post(0, 9_800, 0);
        f.post(1, 10_200, 0);
        assert_eq!(f.median().unwrap().rate, 10_000);

        // One unit further apart on each side: 201 bps, out of band.
        f.advance(1);
        f.post(0, 9_799, 0);
        f.post(1, 10_201, 0);
        assert_eq!(f.median(), Err(OracleError::QuotesDiverge));
    }

    #[test]
    fn test_even_number_of_quotes_averages_the_middle_two_rounding_down() {
        let f = Feeds::new(4);
        f.post(0, 1_000, 0);
        f.post(1, 1_001, 0);
        f.post(2, 1_002, 0);
        f.post(3, 1_005, 0);
        // Middle two: 1001 and 1002, averaging 1001.5.
        assert_eq!(f.median().unwrap().rate, 1_001);
    }

    #[test]
    fn test_five_publishers_tolerate_two_bad_feeds() {
        let f = Feeds::new(5);
        f.post(0, 1_600, 0);
        f.post(1, 1_601, 0);
        f.post(2, 1_602, 0);
        f.post(3, 9_999, 0); // spike
        f.post(4, 1, 0); // crash

        let median = f.median().unwrap();
        assert_eq!(median.rate, 1_601);
        assert_eq!(median.quotes_used, 3);
        assert_eq!(median.outliers, 2);
    }

    #[test]
    fn test_insufficient_quotes() {
        let f = Feeds::new(3);
        // Nobody has quoted.
        assert_eq!(f.median(), Err(OracleError::InsufficientQuotes));
        // One has: still below the minimum of two.
        f.post(0, 1_600, 0);
        assert_eq!(f.median(), Err(OracleError::InsufficientQuotes));
        f.post(1, 1_600, 0);
        assert_eq!(f.median().unwrap().quotes_used, 2);
    }

    #[test]
    fn test_pair_without_publishers_has_no_rate() {
        let f = Feeds::new(0);
        assert_eq!(f.median(), Err(OracleError::RateNotFound));
    }

    #[test]
    fn test_pairs_are_independent() {
        let f = Feeds::new(2);
        f.post(0, 1_600, 0);
        f.post(1, 1_600, 0);
        let ghs = Symbol::new(&f.env, "GHS");
        // Publishers of NGN/USDC are not publishers of GHS/USDC.
        assert_eq!(
            f.client()
                .try_submit_quote(&f.publishers[0], &ghs, &f.quote, &15, &DECIMALS, &NOW),
            Err(Ok(OracleError::NotPublisher))
        );
        assert_eq!(
            f.client().try_get_median_rate(&ghs, &f.quote),
            Err(Ok(OracleError::RateNotFound))
        );
        // And the reversed pair is a different pair.
        assert_eq!(
            f.client().try_get_median_rate(&f.quote, &f.base),
            Err(Ok(OracleError::RateNotFound))
        );
    }

    #[test]
    fn test_at_most_five_publishers_per_pair() {
        let f = Feeds::new(5);
        assert_eq!(MAX_PUBLISHERS_PER_PAIR, 5);
        let sixth = Address::generate(&f.env);
        assert_eq!(
            f.client()
                .try_add_pair_publisher(&f.admin, &f.base, &f.quote, &sixth),
            Err(Ok(OracleError::TooManyPublishers))
        );
        assert_eq!(f.client().get_pair_publishers(&f.base, &f.quote).len(), 5);
        // Another pair has its own five.
        let ghs = Symbol::new(&f.env, "GHS");
        f.client()
            .add_pair_publisher(&f.admin, &ghs, &f.quote, &sixth);

        assert_eq!(
            f.client()
                .try_add_pair_publisher(&f.admin, &f.base, &f.quote, &f.publishers[0]),
            Err(Ok(OracleError::PublisherAlreadyAdded))
        );
    }

    #[test]
    fn test_only_the_admin_manages_publishers_and_config() {
        let f = Feeds::new(1);
        let outsider = Address::generate(&f.env);
        assert_eq!(
            f.client()
                .try_add_pair_publisher(&outsider, &f.base, &f.quote, &outsider),
            Err(Ok(OracleError::NotAdmin))
        );
        assert_eq!(
            f.client()
                .try_remove_pair_publisher(&outsider, &f.base, &f.quote, &f.publishers[0]),
            Err(Ok(OracleError::NotAdmin))
        );
        assert_eq!(
            f.client().try_set_median_config(&outsider, &60, &100, &1),
            Err(Ok(OracleError::NotAdmin))
        );
        assert_eq!(f.client().get_pair_publishers(&f.base, &f.quote).len(), 1);
    }

    #[test]
    fn test_only_registered_publishers_can_quote() {
        let f = Feeds::new(2);
        let outsider = Address::generate(&f.env);
        assert_eq!(
            f.client()
                .try_submit_quote(&outsider, &f.base, &f.quote, &1_600, &DECIMALS, &NOW),
            Err(Ok(OracleError::NotPublisher))
        );
        // A single-feed signer is not a pair publisher.
        f.client().add_feed_signer(&f.admin, &outsider);
        assert_eq!(
            f.client()
                .try_submit_quote(&outsider, &f.base, &f.quote, &1_600, &DECIMALS, &NOW),
            Err(Ok(OracleError::NotPublisher))
        );
    }

    #[test]
    #[should_panic(expected = "Error(Auth, InvalidAction)")]
    fn test_submit_quote_requires_the_publishers_signature() {
        let f = Feeds::new(2);
        f.env.set_auths(&[]);
        f.client()
            .submit_quote(&f.publishers[0], &f.base, &f.quote, &1_600, &DECIMALS, &NOW);
    }

    #[test]
    fn test_removed_publisher_no_longer_counts() {
        let f = Feeds::new(3);
        f.post(0, 1_600, 0);
        f.post(1, 1_600, 0);
        f.post(2, 1_600, 0);

        f.client()
            .remove_pair_publisher(&f.admin, &f.base, &f.quote, &f.publishers[2]);

        assert_eq!(f.median().unwrap().quotes_used, 2);
        assert_eq!(
            f.client()
                .get_publisher_quote(&f.base, &f.quote, &f.publishers[2]),
            None
        );
        assert_eq!(
            f.client().try_submit_quote(
                &f.publishers[2],
                &f.base,
                &f.quote,
                &1_600,
                &DECIMALS,
                &NOW
            ),
            Err(Ok(OracleError::NotPublisher))
        );
        assert_eq!(
            f.client()
                .try_remove_pair_publisher(&f.admin, &f.base, &f.quote, &f.publishers[2]),
            Err(Ok(OracleError::NotPublisher))
        );
    }

    #[test]
    fn test_submit_quote_validation() {
        let f = Feeds::new(2);
        let c = f.client();
        let p = &f.publishers[0];

        for rate in [0i128, -1] {
            assert_eq!(
                c.try_submit_quote(p, &f.base, &f.quote, &rate, &DECIMALS, &NOW),
                Err(Ok(OracleError::InvalidRate))
            );
        }
        // More than the 60 s drift allowance into the future.
        assert_eq!(
            c.try_submit_quote(p, &f.base, &f.quote, &1_600, &DECIMALS, &(NOW + 61)),
            Err(Ok(OracleError::InvalidTimestamp))
        );
        c.submit_quote(p, &f.base, &f.quote, &1_600, &DECIMALS, &(NOW + 60));
        // Already too old when it arrives.
        assert_eq!(
            c.try_submit_quote(
                &f.publishers[1],
                &f.base,
                &f.quote,
                &1_600,
                &DECIMALS,
                &(NOW - 301)
            ),
            Err(Ok(OracleError::PriceStale))
        );
        // Older than the publisher's own previous quote.
        assert_eq!(
            c.try_submit_quote(p, &f.base, &f.quote, &1_600, &DECIMALS, &(NOW + 59)),
            Err(Ok(OracleError::InvalidTimestamp))
        );
        // A different scale from the pair's first quote.
        assert_eq!(
            c.try_submit_quote(&f.publishers[1], &f.base, &f.quote, &1_600, &6, &NOW),
            Err(Ok(OracleError::DecimalsMismatch))
        );
    }

    #[test]
    fn test_median_config_defaults_and_validation() {
        let f = Feeds::new(1);
        let c = f.client();
        assert_eq!(
            c.get_median_config(),
            MedianConfig {
                max_age_secs: 300,
                max_deviation_bps: 200,
                min_publishers: 2
            }
        );

        for (age, bps, min) in [
            (0u64, 200u32, 2u32),
            (300, 200, 0),
            (300, 200, 6),
            (300, 10_001, 2),
        ] {
            assert_eq!(
                c.try_set_median_config(&f.admin, &age, &bps, &min),
                Err(Ok(OracleError::InvalidMedianConfig))
            );
        }
        c.set_median_config(&f.admin, &60, &50, &1);
        assert_eq!(
            c.get_median_config(),
            MedianConfig {
                max_age_secs: 60,
                max_deviation_bps: 50,
                min_publishers: 1
            }
        );
    }

    #[test]
    fn test_configured_guards_are_applied() {
        let f = Feeds::new(3);
        f.post(0, 10_000, 0);
        f.post(1, 10_100, 0); // 1% above
        f.post(2, 10_000, 0);
        assert_eq!(f.median().unwrap().quotes_used, 3);

        // A 50 bps band leaves the 1% quote out.
        f.client().set_median_config(&f.admin, &300, &50, &2);
        let tight = f.median().unwrap();
        assert_eq!((tight.quotes_used, tight.outliers), (2, 1));

        // A 30 s age limit, 31 s later, leaves nothing.
        f.client().set_median_config(&f.admin, &30, &50, &2);
        f.advance(31);
        assert_eq!(f.median(), Err(OracleError::InsufficientQuotes));

        // Requiring three agreeing quotes turns one outlier into a rejection.
        f.client().set_median_config(&f.admin, &300, &50, &3);
        assert_eq!(f.median(), Err(OracleError::QuotesDiverge));
    }

    #[test]
    fn test_min_publishers_of_one_allows_a_single_feed() {
        let f = Feeds::new(1);
        f.client().set_median_config(&f.admin, &300, &200, &1);
        f.post(0, 1_600, 0);
        assert_eq!(f.median().unwrap().rate, 1_600);
    }

    #[test]
    fn test_a_publisher_updates_its_own_quote_only() {
        let f = Feeds::new(3);
        f.post(0, 1_600, 0);
        f.post(1, 1_600, 0);
        f.post(2, 1_600, 0);
        f.advance(10);
        f.post(0, 1_620, 0);

        assert_eq!(
            f.client()
                .get_publisher_quote(&f.base, &f.quote, &f.publishers[0]),
            Some(PublisherQuote {
                rate: 1_620,
                decimals: DECIMALS,
                timestamp: NOW + 10
            })
        );
        assert_eq!(
            f.client()
                .get_publisher_quote(&f.base, &f.quote, &f.publishers[1])
                .unwrap()
                .rate,
            1_600
        );
        assert_eq!(f.median().unwrap().rate, 1_600);
    }

    #[test]
    fn test_very_large_rates_do_not_overflow() {
        let f = Feeds::new(2);
        let huge = i128::MAX - 10;
        f.post(0, huge, 0);
        f.post(1, huge, 0);
        // The deviation arithmetic cannot be done at this size, so nothing is said to agree.
        assert_eq!(f.median(), Err(OracleError::QuotesDiverge));

        // Large but workable: the sum of two would overflow, the median must not.
        let f = Feeds::new(2);
        let large = i128::MAX / 20_000;
        f.post(0, large, 0);
        f.post(1, large - 1, 0);
        assert_eq!(f.median().unwrap().rate, large - 1);
    }

    #[test]
    fn test_median_path_leaves_the_single_feed_path_alone() {
        let f = Feeds::new(2);
        f.post(0, 1_600, 0);
        f.post(1, 1_600, 0);
        // Nothing was written to the single-feed rate.
        assert_eq!(
            f.client().try_get_rate(&f.base, &f.quote),
            Err(Ok(OracleError::RateNotFound))
        );
        // And a single-feed rate does not feed the median.
        let signer = Address::generate(&f.env);
        f.client().add_feed_signer(&f.admin, &signer);
        f.client()
            .set_rate(&signer, &f.base, &f.quote, &9_999, &DECIMALS, &NOW);
        assert_eq!(f.median().unwrap().rate, 1_600);
    }

    #[test]
    fn test_typed_events() {
        let f = Feeds::new(0);
        let p = Address::generate(&f.env);

        f.client()
            .add_pair_publisher(&f.admin, &f.base, &f.quote, &p);
        assert_eq!(
            f.env.events().all().filter_by_contract(&f.id),
            [PairPublisherAdded {
                base: f.base.clone(),
                quote: f.quote.clone(),
                publisher: p.clone()
            }
            .to_xdr(&f.env, &f.id)]
        );

        f.client()
            .submit_quote(&p, &f.base, &f.quote, &1_600, &DECIMALS, &NOW);
        assert_eq!(
            f.env.events().all().filter_by_contract(&f.id),
            [QuoteSubmitted {
                base: f.base.clone(),
                quote: f.quote.clone(),
                publisher: p.clone(),
                rate: 1_600,
                decimals: DECIMALS,
                timestamp: NOW,
            }
            .to_xdr(&f.env, &f.id)]
        );

        f.client().set_median_config(&f.admin, &60, &50, &1);
        assert_eq!(
            f.env.events().all().filter_by_contract(&f.id),
            [MedianConfigUpdated {
                max_age_secs: 60,
                max_deviation_bps: 50,
                min_publishers: 1
            }
            .to_xdr(&f.env, &f.id)]
        );

        f.client()
            .remove_pair_publisher(&f.admin, &f.base, &f.quote, &p);
        assert_eq!(
            f.env.events().all().filter_by_contract(&f.id),
            [PairPublisherRemoved {
                base: f.base.clone(),
                quote: f.quote.clone(),
                publisher: p
            }
            .to_xdr(&f.env, &f.id)]
        );
    }

    #[test]
    fn test_median_of_and_within_deviation() {
        assert_eq!(median_of(&[7]), 7);
        assert_eq!(median_of(&[3, 1]), 2);
        assert_eq!(median_of(&[4, 1]), 2); // 2.5 rounds down
        assert_eq!(median_of(&[5, 1, 3]), 3);
        assert_eq!(median_of(&[9, 1, 5, 3]), 4);
        assert_eq!(median_of(&[5, 4, 3, 2, 1]), 3);
        assert_eq!(median_of(&[i128::MAX, i128::MAX]), i128::MAX);
        assert_eq!(median_of(&[i128::MAX, i128::MAX - 1]), i128::MAX - 1);

        assert!(within_deviation(10_200, 10_000, 200));
        assert!(within_deviation(9_800, 10_000, 200));
        assert!(!within_deviation(10_201, 10_000, 200));
        assert!(!within_deviation(9_799, 10_000, 200));
        assert!(within_deviation(10_000, 10_000, 0));
        assert!(!within_deviation(10_001, 10_000, 0));
    }

    /// The typed events must publish exactly what `env.events().publish(topics, data)` did
    /// before the migration, so indexers reading the old format keep working.
    #[test]
    fn test_events_keep_their_published_format() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000_000);
        let id = env.register(RateOracle, ());
        let client = RateOracleClient::new(&env, &id);
        let admin = Address::generate(&env);
        let signer = Address::generate(&env);

        client.init(&admin, &300);
        assert_eq!(
            env.events().all(),
            vec![
                &env,
                (
                    id.clone(),
                    (symbol_short!("init"), admin.clone()).into_val(&env),
                    300u64.into_val(&env),
                ),
            ]
        );

        client.add_feed_signer(&admin, &signer);
        assert_eq!(
            env.events().all(),
            vec![
                &env,
                (
                    id.clone(),
                    (symbol_short!("add_sgn"), admin.clone()).into_val(&env),
                    signer.clone().into_val(&env),
                ),
            ]
        );

        let base = Symbol::new(&env, "NGN");
        let quote = Symbol::new(&env, "USDC");
        client.set_rate(&signer, &base, &quote, &16_000_000_000i128, &7, &1_000_000);
        assert_eq!(
            env.events().all(),
            vec![
                &env,
                (
                    id.clone(),
                    (symbol_short!("rate_upd"), base.clone(), quote.clone()).into_val(&env),
                    (16_000_000_000i128, 7u32, 1_000_000u64).into_val(&env),
                ),
            ]
        );
        // And the same event through its type.
        assert_eq!(
            env.events().all(),
            [RateUpdated {
                base,
                quote,
                rate: 16_000_000_000,
                decimals: 7,
                timestamp: 1_000_000,
            }
            .to_xdr(&env, &id)]
        );

        client.set_max_staleness(&admin, &600);
        assert_eq!(
            env.events().all(),
            vec![
                &env,
                (
                    id.clone(),
                    (symbol_short!("cfg_stale"), admin.clone()).into_val(&env),
                    600u64.into_val(&env),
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
                    id.clone(),
                    (symbol_short!("set_adm"), admin).into_val(&env),
                    new_admin.into_val(&env),
                ),
            ]
        );
    }
}
