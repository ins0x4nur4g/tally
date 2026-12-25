extern crate std;

use super::*;
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::{Address, Bytes, BytesN, Env};
use std::vec::Vec;

const CAP: i128 = 1_000;
const EXPIRY: u64 = 10_000;

struct Fixture {
    env: Env,
    client: MeterContractClient<'static>,
    contract: Address,
    payer: Address,
    provider: Address,
    token: Address,
    sk: SigningKey,
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let contract = env.register(MeterContract, ());
    let client = MeterContractClient::new(&env, &contract);

    let payer = Address::generate(&env);
    let provider = Address::generate(&env);
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let token = sac.address();
    StellarAssetClient::new(&env, &token).mint(&payer, &5_000);

    let sk = SigningKey::from_bytes(&[7u8; 32]);

    Fixture { env, client, contract, payer, provider, token, sk }
}

fn pk(env: &Env, sk: &SigningKey) -> BytesN<32> {
    BytesN::from_array(env, &sk.verifying_key().to_bytes())
}

fn nonce(env: &Env) -> Bytes {
    Bytes::from_array(env, &[9u8; 32])
}

fn open(f: &Fixture) -> u64 {
    f.client.open(
        &f.payer,
        &f.provider,
        &f.token,
        &pk(&f.env, &f.sk),
        &nonce(&f.env),
        &CAP,
        &EXPIRY,
    )
}

fn to_vec(b: &Bytes) -> Vec<u8> {
    let mut v = std::vec![0u8; b.len() as usize];
    b.copy_into_slice(&mut v);
    v
}

fn sign(f: &Fixture, id: u64, cumulative: i128, seq: u64) -> BytesN<64> {
    let msg = f.client.receipt_hash(&id, &cumulative, &seq);
    let bytes = to_vec(&msg);
    BytesN::from_array(&f.env, &f.sk.sign(&bytes).to_bytes())
}

fn balance(f: &Fixture, who: &Address) -> i128 {
    TokenClient::new(&f.env, &f.token).balance(who)
}

fn contract_error(code: Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(code as u32)
}

macro_rules! assert_err {
    ($call:expr, $expected:expr) => {
        match $call {
            Err(Ok(e)) => assert_eq!(e, contract_error($expected), "wrong error code"),
            other => panic!("expected {:?}, got {:?}", $expected, other),
        }
    };
}

#[test]
fn open_moves_the_cap_into_the_contract() {
    let f = setup();
    let id = open(&f);
    assert_eq!(id, 1);
    assert_eq!(balance(&f, &f.payer), 4_000);
    assert_eq!(balance(&f, &f.contract), CAP);
    assert_eq!(balance(&f, &f.provider), 0);

    let ch = f.client.channel(&id);
    assert_eq!(ch.cap, CAP);
    assert_eq!(ch.spent, 0);
    assert_eq!(ch.seq, 0);
    assert_eq!(ch.expiry, EXPIRY);
    assert_eq!(ch.payer, f.payer);
    assert_eq!(ch.provider, f.provider);
    assert_eq!(f.client.next_id(), 2);
}

#[test]
fn charge_pays_only_the_increment_and_is_cumulative() {
    let f = setup();
    let id = open(&f);

    let paid = f.client.charge(&id, &100, &1, &sign(&f, id, 100, 1));
    assert_eq!(paid, 100);
    assert_eq!(balance(&f, &f.provider), 100);
    assert_eq!(balance(&f, &f.contract), CAP - 100);

    // A later receipt for 250 pays the provider the 150 difference, not 250.
    let paid = f.client.charge(&id, &250, &2, &sign(&f, id, 250, 2));
    assert_eq!(paid, 150);
    assert_eq!(balance(&f, &f.provider), 250);
    assert_eq!(balance(&f, &f.contract), CAP - 250);

    let ch = f.client.channel(&id);
    assert_eq!(ch.spent, 250);
    assert_eq!(ch.seq, 2);
}

#[test]
fn charge_can_reach_the_cap_exactly() {
    let f = setup();
    let id = open(&f);
    f.client.charge(&id, &CAP, &1, &sign(&f, id, CAP, 1));
    assert_eq!(balance(&f, &f.provider), CAP);
    assert_eq!(balance(&f, &f.contract), 0);
    assert_eq!(f.client.channel(&id).spent, CAP);
}

#[test]
fn charge_above_the_cap_is_refused() {
    let f = setup();
    let id = open(&f);
    let sig = sign(&f, id, CAP + 1, 1);
    assert_err!(f.client.try_charge(&id, &(CAP + 1), &1, &sig), Error::CapExceeded);
    assert_eq!(balance(&f, &f.provider), 0);
}

#[test]
fn a_lower_cumulative_is_refused() {
    let f = setup();
    let id = open(&f);
    f.client.charge(&id, &400, &1, &sign(&f, id, 400, 1));
    let sig = sign(&f, id, 300, 2);
    assert_err!(f.client.try_charge(&id, &300, &2, &sig), Error::NotMonotonic);
    assert_eq!(balance(&f, &f.provider), 400);
}

#[test]
fn a_replayed_receipt_is_refused() {
    let f = setup();
    let id = open(&f);
    let sig = sign(&f, id, 100, 1);
    f.client.charge(&id, &100, &1, &sig.clone());
    assert_err!(f.client.try_charge(&id, &100, &1, &sig), Error::StaleSeq);
    assert_eq!(balance(&f, &f.provider), 100);
}

#[test]
fn a_receipt_signed_by_another_key_is_refused() {
    let f = setup();
    let id = open(&f);
    let msg = to_vec(&f.client.receipt_hash(&id, &100, &1));
    let rogue = SigningKey::from_bytes(&[3u8; 32]);
    let sig = BytesN::from_array(&f.env, &rogue.sign(&msg).to_bytes());
    assert!(f.client.try_charge(&id, &100, &1, &sig).is_err());
    assert_eq!(balance(&f, &f.provider), 0);
}

#[test]
fn a_receipt_for_another_channel_does_not_transfer() {
    let f = setup();
    let id = open(&f);
    let sig = sign(&f, id, 100, 1);
    // Same signature, different channel id: the message differs, so it fails.
    let other = f.client.open(
        &f.payer,
        &f.provider,
        &f.token,
        &pk(&f.env, &f.sk),
        &nonce(&f.env),
        &CAP,
        &EXPIRY,
    );
    assert!(f.client.try_charge(&other, &100, &1, &sig).is_err());
}

#[test]
fn charge_after_expiry_is_refused() {
    let f = setup();
    let id = open(&f);
    f.env.ledger().set_timestamp(EXPIRY + 1);
    let sig = sign(&f, id, 100, 1);
    assert_err!(f.client.try_charge(&id, &100, &1, &sig), Error::Expired);
}

#[test]
fn close_refunds_the_unspent_balance() {
    let f = setup();
    let id = open(&f);
    f.client.charge(&id, &300, &1, &sign(&f, id, 300, 1));
    let refund = f.client.close(&id);
    assert_eq!(refund, CAP - 300);
    assert_eq!(balance(&f, &f.payer), 4_000 + (CAP - 300));
    assert_eq!(balance(&f, &f.provider), 300);
    assert!(f.client.try_channel(&id).is_err());
}

#[test]
fn close_after_expiry_needs_no_payer_signature() {
    let f = setup();
    let id = open(&f);
    f.env.ledger().set_timestamp(EXPIRY + 1);
    // Nobody is authorised in this call except the implicit expiry rule.
    f.env.set_auths(&[]);
    let refund = f.client.close(&id);
    assert_eq!(refund, CAP);
    assert_eq!(balance(&f, &f.payer), 5_000);
}

#[test]
fn top_up_raises_the_cap() {
    let f = setup();
    let id = open(&f);
    assert_eq!(f.client.top_up(&id, &500), CAP + 500);
    assert_eq!(balance(&f, &f.contract), CAP + 500);
    // The cap now allows a charge above the original cap.
    let sig = sign(&f, id, 1_200, 1);
    assert_eq!(f.client.charge(&id, &1_200, &1, &sig), 1_200);
}

#[test]
fn receipt_message_has_the_documented_layout() {
    let f = setup();
    let id = open(&f);
    let msg = to_vec(&f.client.receipt_hash(&id, &250, &7));

    let mut expected: Vec<u8> = Vec::new();
    expected.extend_from_slice(b"tally-receipt-v1");
    expected.extend_from_slice(&[9u8; 32]);
    expected.extend_from_slice(&id.to_be_bytes());
    expected.extend_from_slice(&250i128.to_be_bytes());
    expected.extend_from_slice(&7u64.to_be_bytes());

    assert_eq!(msg, expected);
    assert_eq!(msg.len(), 80);
}

#[test]
fn open_rejects_a_zero_cap_and_a_past_expiry() {
    let f = setup();
    assert_err!(
        f.client.try_open(
            &f.payer,
            &f.provider,
            &f.token,
            &pk(&f.env, &f.sk),
            &nonce(&f.env),
            &0,
            &EXPIRY,
        ),
        Error::BadCap
    );
    assert_err!(
        f.client.try_open(
            &f.payer,
            &f.provider,
            &f.token,
            &pk(&f.env, &f.sk),
            &nonce(&f.env),
            &CAP,
            &10,
        ),
        Error::BadExpiry
    );
}
