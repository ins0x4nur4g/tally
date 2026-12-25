# Tally: metered payments for AI agents on Stellar

Agents are starting to buy things per request: a model call, a scrape, a compute
job. Paying on-chain for each of those means a ledger round trip and a fee-paying
account per call, which is too slow and too fiddly for a loop that runs hundreds
of times a minute. Paying off-chain means the agent's owner has to trust the
provider's invoice.

Tally splits it: **one deposit, one signature per call, batched settlement, and a
hard cap the contract enforces.** The agent (payer) opens a channel on Soroban
with a cap and an expiry. The provider serves the request and, when enough has
accrued, settles the latest payer-signed receipt on-chain. The payer never signs a
transaction per call, and a runaway or compromised agent cannot spend past the cap
because the contract refuses any receipt above it.

## How it works

```
   agent (payer)                provider (gateway)                Soroban contract
        |                              |                                  |
        |-- open(cap, expiry) ------------------------------------------->| deposit cap
        |                              |                                  |
        |-- POST /v1/echo ------------>|                                  |
        |<-- 402 {cumulative, seq} ----|                                  |
        |-- POST + signed receipt ---->|  verify ed25519, serve           |
        |                              |-- charge(cum, seq, sig) -------->| pay delta
        |                              |                                  | to provider
        |-- close() ----------------------------------------------------->| refund rest
```

1. `open` moves the cap into the contract and stores the payer's Ed25519 public
   key, a 32-byte deployment nonce, the cap and the expiry.
2. Each paid request returns `402 Payment Required` with the exact cumulative
   amount and sequence number the gateway expects next.
3. The agent signs an 80-byte receipt with the key it opened the channel with and
   retries. The gateway verifies the signature, serves the request, and settles
   on-chain once a threshold has accrued, reusing that same signature.
4. `charge` refuses a cumulative amount below what was already spent
   (`NotMonotonic`), above the cap (`CapExceeded`), a replayed sequence number
   (`StaleSeq`), an expired channel (`Expired`), and any signature that does not
   verify against the payer's key.
5. `close` refunds the unspent balance to the payer. Before expiry the payer must
   authorise it; after expiry anyone can.

The payer's Stellar account key is the receipt key, so there is no second secret
to manage. The gateway pays the fees, so the agent's account only needs the
deposit.

## The receipt

80 bytes, big-endian, identical in Rust (`receipt_message`) and JavaScript
(`gateway/receipt.js`):

| offset | bytes | field |
| --- | --- | --- |
| 0 | 16 | `tally-receipt-v1` |
| 16 | 32 | channel nonce |
| 48 | 8 | channel id (u64) |
| 56 | 16 | cumulative spent (i128) |
| 72 | 8 | sequence number (u64) |

The contract exposes `receipt_hash(id, cumulative, seq)` so any client can check
its encoding against the chain. The demo does that before it spends anything:
`client bytes == contract receipt_hash: true`.

## Contract API

| function | who signs | what it does |
| --- | --- | --- |
| `open(payer, provider, token, payer_key, nonce, cap, expiry) -> u64` | payer | deposit the cap, create the channel |
| `top_up(id, amount) -> i128` | payer | raise the cap |
| `charge(id, cumulative, seq, sig) -> i128` | nobody (provider submits) | pay the delta against a signed receipt |
| `close(id) -> i128` | payer, or anyone after expiry | refund the unspent balance |
| `channel(id)`, `next_id()`, `receipt_hash(id, cumulative, seq)` | - | views |

Errors: `BadCap 1`, `BadExpiry 2`, `NotFound 3`, `Expired 4`, `CapExceeded 5`,
`NotMonotonic 6`, `StaleSeq 7`, `BadSignature 8`.

## Proof it runs on testnet

Contract: [`CBG3MR4LLQDCP7APWO6N43VY7FP4XQ7K4NFC7H5MYDDC7TR2IYVDNXYE`](https://stellar.expert/explorer/testnet/contract/CBG3MR4LLQDCP7APWO6N43VY7FP4XQ7K4NFC7H5MYDDC7TR2IYVDNXYE)
(native XLM as the payment token, 1 XLM cap, 0.01 XLM per request).

| step | transaction |
| --- | --- |
| deploy the contract | [`4462918cea141d2cd140aafb0f5eb7d9fe3b604017dfbfb5d580d8cdafc0a524`](https://stellar.expert/explorer/testnet/tx/4462918cea141d2cd140aafb0f5eb7d9fe3b604017dfbfb5d580d8cdafc0a524) |
| open channel 2, 1 XLM cap | [`e0f9aa6873c655eb9a18fda7764342d13f60fcb77522021fd3837768d4561ebb`](https://stellar.expert/explorer/testnet/tx/e0f9aa6873c655eb9a18fda7764342d13f60fcb77522021fd3837768d4561ebb) |
| settle 0.05 XLM after call 5 | [`ba56501ab44d876fea000afac356049ff38657d74e5d8251b5b5bd5c03f9980c`](https://stellar.expert/explorer/testnet/tx/ba56501ab44d876fea000afac356049ff38657d74e5d8251b5b5bd5c03f9980c) |
| settle 0.10 XLM after call 10 | [`f1d2b8e9da438d01b12a1b804dff8c74678d70f83b76b02528e5233d67319c02`](https://stellar.expert/explorer/testnet/tx/f1d2b8e9da438d01b12a1b804dff8c74678d70f83b76b02528e5233d67319c02) |
| settle the final 0.12 XLM | [`4b0ff0c3605fe6133f7b0f72372808407dc46a432d0836751d8e6f9b230ecf5b`](https://stellar.expert/explorer/testnet/tx/4b0ff0c3605fe6133f7b0f72372808407dc46a432d0836751d8e6f9b230ecf5b) |
| close, refund 0.88 XLM | [`e8cd5c7b31a6f9780559e0cdd5aaeb087074c9170722e9d9da80fbb2fb049768`](https://stellar.expert/explorer/testnet/tx/e8cd5c7b31a6f9780559e0cdd5aaeb087074c9170722e9d9da80fbb2fb049768) |

Twelve paid HTTP calls produced three settlements: 0.12 XLM reached the provider,
0.88 XLM went back to the payer, and the agent's account never paid a network fee.
A thirteenth charge for `cap + 1` stroops was refused with `Error(Contract, #5)`
(CapExceeded) before it could reach the ledger. `gateway/demo-output.json` is the
raw output of that run.

An earlier run of the same demo (channel 1) produced open `721c5e41…`, settles
`4ae36c92…`, `34dc712a…`, `84f62c71…` and close `695bebf0…` with the same
numbers, which is how the run above was debugged.

## Layout

```
contracts/meter/src/lib.rs     the Soroban contract
contracts/meter/src/test.rs    14 tests: cap, monotonicity, replay, expiry, refunds
gateway/server.js              the 402 gateway and settlement loop
gateway/agent.js               the agent client that answers 402s
gateway/receipt.js             the receipt encoding, sign and verify
gateway/chain.js               Stellar RPC helpers
gateway/demo.js                the end-to-end run above
```

## How to run

See [AGENTS.md](AGENTS.md) for the exact commands. Short version:

```bash
cargo test --workspace        # 14 contract tests, offline
stellar contract build
cd gateway && npm install && node --test
node demo.js                  # needs TALLY_CONTRACT and two funded testnet keys
```

## What is not done

Being explicit, because the interesting parts are the ones still missing:

- **Testnet only.** Nothing here has touched mainnet, and the gateway has never
  served real traffic.
- **The gateway keeps unsettled receipts in memory.** A restart loses the tail
  until the agent sends its next receipt, which carries the cumulative total and
  so recovers it. A production provider would persist the last receipt.
- **No per-request on-chain settlement.** That is the design, not an oversight:
  the point is one deposit and one signature per call. The trade-off is that the
  provider extends a little credit between settlements, bounded by the cap.
- **One provider per channel, no key rotation, no dispute path.** If a provider
  disappears mid-window, the payer's `close` returns what was not settled.
- **The demo runs the gateway in-process** on an ephemeral port rather than as a
  long-lived service.
- **The contract has not been audited.** It is small and tested, but nobody
  independent has looked at it.
