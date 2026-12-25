'use strict';
// The agent side: holds the receipt key, answers a 402 with a signed cumulative
// receipt, and never touches the chain or pays a fee.
const { signReceipt } = require('./receipt');

class MeteredAgent {
  constructor({ baseUrl, seed, nonce }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.seed = Buffer.from(seed);
    this.nonce = Buffer.from(nonce);
    this.paidCalls = 0;
    this.lastQuote = null;
    this.lastReceipt = null;
  }

  async call(text, units = 1) {
    const url = `${this.baseUrl}/v1/echo`;
    const payload = JSON.stringify({ text, units });
    const headers = { 'content-type': 'application/json' };

    let res = await fetch(url, { method: 'POST', headers, body: payload });
    if (res.status === 402) {
      const quote = await res.json();
      this.lastQuote = quote;
      const sig = signReceipt({
        seed: this.seed,
        nonce: this.nonce,
        id: quote.channel,
        cumulative: quote.cumulative,
        seq: quote.seq,
      });
      const receipt = Buffer.from(
        JSON.stringify({ cumulative: quote.cumulative, seq: quote.seq, sig: sig.toString('base64') }),
      ).toString('base64');
      res = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'x-tally-receipt': receipt },
        body: payload,
      });
      this.paidCalls += 1;
      this.lastReceipt = { cumulative: quote.cumulative, seq: quote.seq, sig };
    }
    if (!res.ok) throw new Error(`gateway ${res.status}: ${await res.text()}`);
    return res.json();
  }
}

module.exports = { MeteredAgent };
