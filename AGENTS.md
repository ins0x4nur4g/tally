# Running Tally

Prerequisites: Rust 1.84+ with the `wasm32v1-none` target, Stellar CLI 30.x, Node 22.12+.

```bash
# 1. contract
rustup target add wasm32v1-none
cargo test --workspace                 # 14 tests, no network needed
stellar contract build                 # writes target/wasm32v1-none/release/tally_meter.wasm

# 2. deploy to testnet and fund two throwaway accounts
stellar keys generate payer --network testnet --fund
stellar keys generate provider --network testnet --fund
stellar contract deploy --wasm target/wasm32v1-none/release/tally_meter.wasm \
  --source payer --network testnet

# 3. run the end-to-end demo against that contract
cd gateway && npm install
export TALLY_CONTRACT=<contract id from the deploy step>
export TALLY_PAYER_SECRET=$(stellar keys show payer)
export TALLY_PROVIDER_SECRET=$(stellar keys show provider)
node demo.js
```

`node demo.js` opens a channel, makes 12 paid HTTP calls through the gateway,
settles on-chain twice plus a final settlement, tries a charge one stroop above
the cap and prints the contract's refusal, then closes the channel and prints the
refund. Every step prints its transaction hash; the same data lands in
`gateway/demo-output.json`.

No secrets belong in the repo: the demo reads both keys from environment
variables, and `stellar keys show` reads them from the local CLI keystore.
