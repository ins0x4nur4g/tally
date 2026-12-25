'use strict';
// End-to-end run on Stellar testnet: open a channel, pay for 12 API calls with
// signed receipts, settle twice, prove the cap holds, close and refund.
const fs = require('node:fs');
const path = require('node:path');
const chain = require('./chain');
const { receiptMessage, signReceipt } = require('./receipt');
const { createGateway } = require('./server');
const { MeteredAgent } = require('./agent');

const NATIVE_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const XLM = 10_000_000n; // stroops

async function main() {
  const contractId = process.env.TALLY_CONTRACT;
  if (!contractId) throw new Error('set TALLY_CONTRACT');
  const token = process.env.TALLY_TOKEN || NATIVE_SAC;
  const cap = BigInt(process.env.TALLY_CAP || XLM.toString()); // 1 XLM
  const pricePerUnit = BigInt(process.env.TALLY_PRICE || '100000'); // 0.01 XLM
  const settleEvery = BigInt(process.env.TALLY_SETTLE_EVERY || '500000');
  const calls = Number(process.env.TALLY_CALLS || 12);

  const payer = chain.keypairFromSecret(process.env.TALLY_PAYER_SECRET);
  const provider = chain.keypairFromSecret(process.env.TALLY_PROVIDER_SECRET);
  const nonce = Buffer.from(process.env.TALLY_NONCE_HEX || '5ec0ffee'.repeat(8), 'hex');
  const payerKey = payer.rawPublicKey();

  const out = { contract: contractId, token, cap: cap.toString(), price_per_unit: pricePerUnit.toString(), steps: [] };
  const say = (m) => console.log(m);

  // 1. open a channel
  const nextId = Number(await chain.read(contractId, 'next_id', [], payer.publicKey()));
  const expiry = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const openTx = await chain.invoke(
    contractId,
    'open',
    [
      chain.scv.addr(payer.publicKey()),
      chain.scv.addr(provider.publicKey()),
      chain.scv.addr(token),
      chain.scv.bytes(payerKey),
      chain.scv.bytes(nonce),
      chain.scv.i128(cap),
      chain.scv.u64(expiry),
    ],
    payer,
  );
  const channelId = nextId;
  out.channel = channelId;
  out.steps.push({ step: 'open', hash: openTx.hash, ledger: openTx.ledger, url: chain.explorerTx(openTx.hash) });
  say(`open      channel ${channelId} capped at ${cap} stroops  tx ${openTx.hash}`);

  const ch = await chain.read(contractId, 'channel', [chain.scv.u64(channelId)], payer.publicKey());
  say(`          on-chain cap=${ch.cap} spent=${ch.spent} seq=${ch.seq} expiry=${ch.expiry}`);

  // 2. the receipt the client signs must match the contract's own view
  const local = receiptMessage({ nonce, id: channelId, cumulative: 250000n, seq: 7 });
  const onchain = Buffer.from(
    await chain.read(contractId, 'receipt_hash', [chain.scv.u64(channelId), chain.scv.i128(250000n), chain.scv.u64(7)], payer.publicKey()),
  );
  const match = local.equals(onchain);
  out.receipt_layout_match = match;
  say(`receipt   client bytes == contract receipt_hash: ${match}`);
  if (!match) throw new Error('receipt encoding does not match the contract');

  // 3. run the gateway in-process and pay for calls through it
  const server = createGateway({
    contractId,
    channelId,
    token,
    nonce,
    payerKey,
    providerKp: provider,
    pricePerUnit,
    settleEvery,
    log: (m) => say(`          ${m}`),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const agent = new MeteredAgent({ baseUrl: `http://127.0.0.1:${port}`, seed: payer.rawSecretKey(), nonce });
  say(`gateway   listening on 127.0.0.1:${port}`);

  let unpaid = null;
  for (let i = 1; i <= calls; i += 1) {
    if (i === 1) {
      const probe = await fetch(`http://127.0.0.1:${port}/v1/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'probe', units: 1 }),
      });
      unpaid = { status: probe.status, body: await probe.json() };
      say(`402       unpaid probe -> ${unpaid.status} asking for ${unpaid.body.cumulative} stroops at seq ${unpaid.body.seq}`);
    }
    const res = await agent.call(`payload-${i}`, 1);
    if (res.settlement) {
      out.steps.push({ step: 'settle', hash: res.settlement.hash, ledger: res.settlement.ledger, cumulative: res.cumulative, url: chain.explorerTx(res.settlement.hash) });
    }
    say(`call ${String(i).padStart(2)}   paid, cumulative ${res.cumulative} stroops, settled ${res.settled}`);
  }
  out.unpaid_probe = unpaid;
  out.served = server.state.served;
  out.cumulative = server.state.cumulative.toString();
  out.settled = server.state.settled.toString();

  // 4. settle whatever is left, reusing the last receipt
  const last = agent.lastReceipt;
  if (BigInt(last.cumulative) > BigInt(server.state.settled)) {
    const tx = await server.settle(BigInt(last.cumulative), Number(last.seq), Buffer.from(last.sig, 'base64'));
    out.steps.push({ step: 'settle_final', hash: tx.hash, ledger: tx.ledger, cumulative: last.cumulative, url: chain.explorerTx(tx.hash) });
    say(`settle    remainder settled in ${tx.hash}`);
  }

  // 5. prove the cap holds: a receipt for cap + 1 must be refused by the contract
  const overCap = cap + 1n;
  const overSeq = Number(server.state.seq) + 1;
  const overSig = signReceipt({ seed: payer.rawSecretKey(), nonce, id: channelId, cumulative: overCap, seq: overSeq });
  try {
    await chain.invoke(
      contractId,
      'charge',
      [chain.scv.u64(channelId), chain.scv.i128(overCap), chain.scv.u64(overSeq), chain.scv.bytes(overSig)],
      provider,
    );
    out.cap_enforced = false;
    say('cap       NOT enforced: a charge above the cap went through');
  } catch (err) {
    out.cap_enforced = true;
    out.over_cap = {
      attempted: overCap.toString(),
      hash: err.hash || null,
      rejected_at: err.hash ? 'ledger' : 'simulation',
      error: String(err.message).slice(0, 300),
    };
    say(`cap       refused ${overCap} stroops as expected (${out.over_cap.rejected_at}) ${out.over_cap.hash || ''}`);
  }

  // 6. close and refund the unspent balance
  const closeTx = await chain.invoke(contractId, 'close', [chain.scv.u64(channelId)], payer);
  out.steps.push({ step: 'close', hash: closeTx.hash, ledger: closeTx.ledger, refunded: closeTx.returnValue, url: chain.explorerTx(closeTx.hash) });
  say(`close     refunded ${closeTx.returnValue} stroops  tx ${closeTx.hash}`);

  const gone = await chain.read(contractId, 'channel', [chain.scv.u64(channelId)], payer.publicKey()).catch((e) => String(e.message));
  out.channel_after_close = typeof gone === 'string' ? 'removed' : gone;
  say(`          channel after close: ${out.channel_after_close}`);

  out.payer = payer.publicKey();
  out.provider = provider.publicKey();
  out.settlements = server.state.settlements;
  out.explorer = chain.explorerContract(contractId);
  const file = path.join(__dirname, 'demo-output.json');
  const json = JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
  fs.writeFileSync(file, `${json}\n`);
  say(`\nwrote ${file}`);
  server.close();
}

main().catch((err) => {
  console.error(`demo failed: ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
