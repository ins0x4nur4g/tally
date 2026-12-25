'use strict';
// A metered HTTP gateway: it answers 402 with the cumulative amount it wants
// signed, serves the request once the payer's receipt verifies, and settles the
// latest receipt on-chain whenever enough has accrued. The provider pays fees.
const http = require('node:http');
const crypto = require('node:crypto');
const { verifyReceipt } = require('./receipt');
const chain = require('./chain');

const PRICE_PER_UNIT = 100_000n; // stroops (0.01 XLM)
const SETTLE_EVERY = 500_000n; // settle once this much is unsettled

function createGateway(cfg) {
  const { contractId, channelId, token, nonce, payerKey, providerKp } = cfg;
  const pricePerUnit = BigInt(cfg.pricePerUnit ?? PRICE_PER_UNIT);
  const settleEvery = BigInt(cfg.settleEvery ?? SETTLE_EVERY);
  const log = cfg.log || (() => {});
  const state = { cumulative: 0n, seq: 0, settled: 0n, served: 0, settlements: [] };

  async function settle(cumulative, seq, signature) {
    const res = await chain.invoke(
      contractId,
      'charge',
      [chain.scv.u64(channelId), chain.scv.i128(cumulative), chain.scv.u64(seq), chain.scv.bytes(signature)],
      providerKp,
    );
    state.settled = cumulative;
    state.settlements.push({ hash: res.hash, ledger: res.ledger, cumulative: cumulative.toString(), seq });
    log(`settled ${cumulative} stroops (seq ${seq}) in ${res.hash}`);
    return res;
  }

  function work(text, units) {
    const digest = crypto.createHash('sha256').update(String(text)).digest('hex');
    return { echo: String(text), sha256: digest, units };
  }

  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/v1/channel') {
        return send(200, {
          contract: contractId,
          channel: channelId,
          token,
          price_per_unit: pricePerUnit.toString(),
          settle_every: settleEvery.toString(),
          cumulative: state.cumulative.toString(),
          seq: state.seq,
          settled: state.settled.toString(),
          served: state.served,
          settlements: state.settlements,
        });
      }
      if (req.method !== 'POST' || url.pathname !== '/v1/echo') {
        return send(404, { error: 'not_found' });
      }

      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      const units = BigInt(body.units ?? 1);
      const cost = pricePerUnit * units;
      const due = state.cumulative + cost;
      const nextSeq = state.seq + 1;

      const header = req.headers['x-tally-receipt'];
      if (!header) {
        return send(402, {
          error: 'payment_required',
          scheme: 'tally-receipt-v1',
          contract: contractId,
          channel: channelId,
          token,
          price_per_unit: pricePerUnit.toString(),
          units: units.toString(),
          cumulative: due.toString(),
          seq: nextSeq,
        });
      }

      const receipt = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
      const cumulative = BigInt(receipt.cumulative);
      const seq = Number(receipt.seq);
      const signature = Buffer.from(receipt.sig, 'base64');

      if (cumulative !== due || seq !== nextSeq) {
        return send(402, {
          error: 'stale_quote',
          expected: { cumulative: due.toString(), seq: nextSeq },
          got: { cumulative: cumulative.toString(), seq },
        });
      }
      if (!verifyReceipt({ publicKey: payerKey, nonce, id: channelId, cumulative, seq, signature })) {
        return send(403, { error: 'bad_receipt' });
      }

      const result = work(body.text, units.toString());
      state.cumulative = cumulative;
      state.seq = seq;
      state.served += 1;

      let settlement = null;
      if (state.cumulative - state.settled >= settleEvery) {
        const tx = await settle(cumulative, seq, signature);
        settlement = { hash: tx.hash, ledger: tx.ledger };
      }
      return send(200, {
        result,
        cumulative: state.cumulative.toString(),
        seq: state.seq,
        settled: state.settled.toString(),
        settlement,
      });
    } catch (err) {
      return send(500, { error: 'internal', message: String(err && err.message ? err.message : err) });
    }
  });

  server.state = state;
  server.settle = settle;
  return server;
}

module.exports = { createGateway, PRICE_PER_UNIT, SETTLE_EVERY };

if (require.main === module) {
  const contractId = process.env.TALLY_CONTRACT;
  const channelId = process.env.TALLY_CHANNEL;
  const nonce = Buffer.from(process.env.TALLY_NONCE || '', 'hex');
  const payerKey = Buffer.from(process.env.TALLY_PAYER_KEY || '', 'hex');
  const providerKp = chain.keypairFromSecret(process.env.TALLY_PROVIDER_SECRET);
  const token = process.env.TALLY_TOKEN;
  if (!contractId || !channelId || nonce.length !== 32 || payerKey.length !== 32) {
    console.error('set TALLY_CONTRACT, TALLY_CHANNEL, TALLY_NONCE (hex32), TALLY_PAYER_KEY (hex32), TALLY_PROVIDER_SECRET, TALLY_TOKEN');
    process.exit(1);
  }
  const server = createGateway({
    contractId,
    channelId: Number(channelId),
    token,
    nonce,
    payerKey,
    providerKp,
    log: (m) => console.log(`[gateway] ${m}`),
  });
  const port = Number(process.env.PORT || 8402);
  server.listen(port, () => console.log(`[gateway] listening on http://127.0.0.1:${port}`));
}
