#![no_std]
//! Tally: metered prepaid channels for agent API payments.
//!
//! An agent (payer) deposits a capped balance once. A provider then charges the
//! channel with a cumulative receipt signed by the payer's key, so settlement is
//! one signature per charge and the agent never has to sign a transaction per
//! API call. The contract enforces the payer's hard cap, a monotonic receipt
//! sequence, and an expiry, so a runaway or compromised agent cannot spend past
//! the cap it opened the channel with.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Bytes, BytesN, Env,
};

/// Domain separation prefix for the signed receipt message.
const PREFIX: &[u8] = b"tally-receipt-v1";

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Channel {
    pub payer: Address,
    pub provider: Address,
    pub token: Address,
    /// Ed25519 public key the payer signs receipts with.
    pub payer_key: BytesN<32>,
    /// Deployment nonce, so a receipt cannot be replayed against another deployment.
    pub nonce: Bytes,
    pub cap: i128,
    pub spent: i128,
    pub seq: u64,
    pub expiry: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    NextId,
    Channel(u64),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    BadCap = 1,
    BadExpiry = 2,
    NotFound = 3,
    Expired = 4,
    CapExceeded = 5,
    NotMonotonic = 6,
    StaleSeq = 7,
    BadSignature = 8,
}

fn load(env: &Env, id: u64) -> Channel {
    env.storage()
        .persistent()
        .get(&DataKey::Channel(id))
        .unwrap_or_else(|| soroban_sdk::panic_with_error!(env, Error::NotFound))
}

fn store(env: &Env, id: u64, ch: &Channel) {
    env.storage().persistent().set(&DataKey::Channel(id), ch);
    env.storage()
        .persistent()
        .extend_ttl(&DataKey::Channel(id), 100_000, 500_000);
}

/// Build the exact byte string the payer signs for a charge.
pub fn receipt_message(env: &Env, ch: &Channel, id: u64, cumulative: i128, seq: u64) -> Bytes {
    let mut msg = Bytes::new(env);
    msg.extend_from_slice(PREFIX);
    msg.append(&ch.nonce);
    msg.extend_from_slice(&id.to_be_bytes());
    msg.extend_from_slice(&cumulative.to_be_bytes());
    msg.extend_from_slice(&seq.to_be_bytes());
    msg
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Opened {
    #[topic]
    pub payer: Address,
    #[topic]
    pub provider: Address,
    pub id: u64,
    pub cap: i128,
    pub expiry: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ToppedUp {
    #[topic]
    pub payer: Address,
    pub id: u64,
    pub cap: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Charged {
    #[topic]
    pub provider: Address,
    pub id: u64,
    pub cumulative: i128,
    pub seq: u64,
    pub delta: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Closed {
    #[topic]
    pub payer: Address,
    pub id: u64,
    pub refund: i128,
    pub spent: i128,
}

#[contract]
pub struct MeterContract;

#[contractimpl]
impl MeterContract {
    /// Open a channel and move `cap` of `token` from the payer into the contract.
    /// Returns the channel id.
    #[allow(clippy::too_many_arguments)]
    pub fn open(
        env: Env,
        payer: Address,
        provider: Address,
        token: Address,
        payer_key: BytesN<32>,
        nonce: Bytes,
        cap: i128,
        expiry: u64,
    ) -> u64 {
        payer.require_auth();
        if cap <= 0 {
            soroban_sdk::panic_with_error!(&env, Error::BadCap);
        }
        if expiry <= env.ledger().timestamp() {
            soroban_sdk::panic_with_error!(&env, Error::BadExpiry);
        }

        token::Client::new(&env, &token).transfer(
            &payer,
            &env.current_contract_address(),
            &cap,
        );

        let id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextId)
            .unwrap_or(1u64);
        env.storage().instance().set(&DataKey::NextId, &(id + 1));

        let ch = Channel {
            payer: payer.clone(),
            provider: provider.clone(),
            token,
            payer_key,
            nonce,
            cap,
            spent: 0,
            seq: 0,
            expiry,
        };
        store(&env, id, &ch);
        Opened {
            payer,
            provider,
            id,
            cap,
            expiry,
        }
        .publish(&env);
        id
    }

    /// Add funds to a channel's cap. Payer authorises.
    pub fn top_up(env: Env, id: u64, amount: i128) -> i128 {
        let mut ch = load(&env, id);
        ch.payer.require_auth();
        if amount <= 0 {
            soroban_sdk::panic_with_error!(&env, Error::BadCap);
        }
        token::Client::new(&env, &ch.token).transfer(
            &ch.payer,
            &env.current_contract_address(),
            &amount,
        );
        ch.cap += amount;
        store(&env, id, &ch);
        ToppedUp {
            payer: ch.payer.clone(),
            id,
            cap: ch.cap,
        }
        .publish(&env);
        ch.cap
    }

    /// Settle up to `cumulative` spent, authorised by a payer-signed receipt.
    /// The provider pays the transaction fee; the payer only ever signs receipts.
    /// Returns the amount transferred to the provider in this call.
    pub fn charge(env: Env, id: u64, cumulative: i128, seq: u64, sig: BytesN<64>) -> i128 {
        let mut ch = load(&env, id);
        if env.ledger().timestamp() > ch.expiry {
            soroban_sdk::panic_with_error!(&env, Error::Expired);
        }
        if cumulative < ch.spent {
            soroban_sdk::panic_with_error!(&env, Error::NotMonotonic);
        }
        if cumulative > ch.cap {
            soroban_sdk::panic_with_error!(&env, Error::CapExceeded);
        }
        if seq <= ch.seq {
            soroban_sdk::panic_with_error!(&env, Error::StaleSeq);
        }

        let msg = receipt_message(&env, &ch, id, cumulative, seq);
        env.crypto().ed25519_verify(&ch.payer_key, &msg, &sig);

        let delta = cumulative - ch.spent;
        if delta > 0 {
            token::Client::new(&env, &ch.token).transfer(
                &env.current_contract_address(),
                &ch.provider,
                &delta,
            );
        }
        ch.spent = cumulative;
        ch.seq = seq;
        store(&env, id, &ch);

        Charged {
            provider: ch.provider.clone(),
            id,
            cumulative,
            seq,
            delta,
        }
        .publish(&env);
        delta
    }

    /// Close a channel and refund what was not spent. Before expiry the payer
    /// must authorise; after expiry anyone may close it.
    pub fn close(env: Env, id: u64) -> i128 {
        let ch = load(&env, id);
        if env.ledger().timestamp() <= ch.expiry {
            ch.payer.require_auth();
        }
        let refund = ch.cap - ch.spent;
        if refund > 0 {
            token::Client::new(&env, &ch.token).transfer(
                &env.current_contract_address(),
                &ch.payer,
                &refund,
            );
        }
        env.storage().persistent().remove(&DataKey::Channel(id));
        Closed {
            payer: ch.payer.clone(),
            id,
            refund,
            spent: ch.spent,
        }
        .publish(&env);
        refund
    }

    // ---- views -------------------------------------------------------------

    pub fn channel(env: Env, id: u64) -> Channel {
        load(&env, id)
    }

    pub fn next_id(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::NextId)
            .unwrap_or(1u64)
    }

    /// The exact message the payer must sign for this charge, so any client or
    /// judge can reproduce a receipt byte for byte.
    pub fn receipt_hash(env: Env, id: u64, cumulative: i128, seq: u64) -> Bytes {
        let ch = load(&env, id);
        receipt_message(&env, &ch, id, cumulative, seq)
    }
}

#[cfg(test)]
mod test;
