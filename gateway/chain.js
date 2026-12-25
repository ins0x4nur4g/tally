'use strict';
// Thin Stellar testnet helpers: read a view, submit an invocation, wait for it.
const {
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  Address,
  nativeToScVal,
  scValToNative,
  rpc,
} = require('@stellar/stellar-sdk');

const RPC_URL = process.env.STELLAR_RPC_URL || 'https://soroban-testnet.stellar.org';
const NETWORK = process.env.STELLAR_NETWORK || 'testnet';
const PASSPHRASE = process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET;
const server = new rpc.Server(RPC_URL, { allowHttp: false });

const u64 = (v) => nativeToScVal(BigInt(v), { type: 'u64' });
const i128 = (v) => nativeToScVal(BigInt(v), { type: 'i128' });
const bytes = (v) => nativeToScVal(Buffer.from(v), { type: 'bytes' });
const addr = (v) => new Address(v).toScVal();

async function sourceAccount(publicKey) {
  return server.getAccount(publicKey);
}

/** Simulate a view function and return its native value. */
async function read(contractId, method, args, caller) {
  const contract = new Contract(contractId);
  const account = await sourceAccount(caller);
  const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: PASSPHRASE })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (sim.error) throw new Error(`simulate ${method} failed: ${sim.error}`);
  const ret = sim.result && sim.result.retval;
  return ret ? scValToNative(ret) : undefined;
}

/** Submit an invocation signed by `signer` and wait for the ledger result. */
async function invoke(contractId, method, args, signer, { fee = '2000000' } = {}) {
  const contract = new Contract(contractId);
  const account = await sourceAccount(signer.publicKey());
  let tx = new TransactionBuilder(account, { fee, networkPassphrase: PASSPHRASE })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();
  tx = await server.prepareTransaction(tx);
  tx.sign(signer);
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') {
    const err = new Error(`send ${method} failed: ${JSON.stringify(sent.errorResult)}`);
    err.hash = sent.hash;
    err.errorResult = sent.errorResult;
    throw err;
  }
  let got = await server.getTransaction(sent.hash);
  const deadline = Date.now() + 60_000;
  while (got.status === 'NOT_FOUND' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    got = await server.getTransaction(sent.hash);
  }
  if (got.status !== 'SUCCESS') {
    const err = new Error(`tx ${sent.hash} ended ${got.status}`);
    err.hash = sent.hash;
    throw err;
  }
  const ret = got.returnValue ? scValToNative(got.returnValue) : undefined;
  return { hash: sent.hash, ledger: got.ledger, returnValue: ret };
}

function keypairFromSecret(secret) {
  return Keypair.fromSecret(secret);
}

function explorerTx(hash) {
  return `https://stellar.expert/explorer/${NETWORK}/tx/${hash}`;
}

function explorerContract(id) {
  return `https://stellar.expert/explorer/${NETWORK}/contract/${id}`;
}

module.exports = {
  RPC_URL,
  NETWORK,
  PASSPHRASE,
  server,
  read,
  invoke,
  keypairFromSecret,
  explorerTx,
  explorerContract,
  scv: { u64, i128, bytes, addr },
};
