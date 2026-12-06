// Moves signet bitcoin into Tachi so the agents can pay for gas. Safe to re-run: every finished
// step is recorded in deployments.json and skipped.
//
//   L1  signet coins at the underwriter's P2WPKH address      (a human has to claim these from a faucet)
//    └─▶ funding tx into a Taurus vault (P2TR: underwriter key + the Tachi validator quorum)
//   L2  DEPOSIT tx: the same sats appear as a VTXO owned by the underwriter's Tachi account
//    └─▶ ledger transfer of a small float to the buyer agent's account
//
// Env: DEPOSIT_SATS (default 20000, or everything available if less), BUYER_SATS (default 1500), FEE_RATE (sat/vB, default 2)
import * as bitcoin from "bitcoinjs-lib";
import { createVault, verifyVaultP2tr, registerVault, buildTachiTxDeposit, buildTachiTxLedgerTransfer, signTachiTx, encodeTachiTx, vtxoIdFromDeposit, tachiTxHash } from "@tachibtc/taurus-vault-core";
import { RPC_URL, L1_API, L1_EXPLORER, client, loadAgents, loadState, saveState, spendable, getJson, sleep, sats, txLink } from "./config.mjs";
import { l1Address } from "./keys.mjs";

const NET = bitcoin.networks.testnet; // signet shares testnet address prefixes
const MIN_DEPOSIT = 6000n;
const { underwriter, buyer } = loadAgents();
const funding = () => loadState().funding || {};
const save = (patch) => saveState({ funding: { ...funding(), ...patch } });
const tachiSigner = (a) => ({ publicKey: Buffer.from(a.compressed, "hex"), sign: (h) => a.ecdsaSign(h), signSchnorr: (h) => Buffer.from(a.schnorrSign(h)) });

async function broadcastTachi(hexTx, label) {
  try {
    const res = await client.broadcastTxSync(hexTx);
    if (res?.result?.code !== 0) throw new Error(res?.result?.log || JSON.stringify(res).slice(0, 300));
  } catch (e) {
    if (!/already exists in cache/i.test(e.message)) throw new Error(`${label} rejected: ${e.message}`);
  }
}
async function waitFor(what, fn, seconds = 120) {
  for (let i = 0; i < seconds / 2; i++) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(2000);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Build and sign the L1 funding transaction (exported for the offline self-check in fund-check.mjs). */
export function buildFundingTx({ utxos, vaultScript, depositSats, feeRate, agent }) {
  const pay = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(agent.compressed, "hex"), network: NET });
  const total = utxos.reduce((s, u) => s + BigInt(u.value), 0n);
  const vsize = (outs) => Math.ceil(10.5 + 68 * utxos.length + 43 + 31 * (outs - 1));
  let fee = BigInt(Math.ceil(vsize(2) * feeRate));
  let amount = depositSats;
  let change = total - amount - fee;
  if (change < 546n) {
    // not enough for a change output: put everything that is left into the vault
    fee = BigInt(Math.ceil(vsize(1) * feeRate));
    if (total - fee < amount) amount = total - fee;
    change = 0n;
  }
  if (amount < MIN_DEPOSIT) throw new Error(`only ${total} sats on L1: need at least ${MIN_DEPOSIT + fee}`);
  const psbt = new bitcoin.Psbt({ network: NET });
  for (const u of utxos) psbt.addInput({ hash: u.txid, index: u.vout, sequence: 0xfffffffd, witnessUtxo: { script: pay.output, value: BigInt(u.value) } });
  psbt.addOutput({ script: vaultScript, value: amount });
  if (change > 0n) psbt.addOutput({ script: pay.output, value: change });
  psbt.signAllInputs({ publicKey: Buffer.from(agent.compressed, "hex"), sign: (hash) => agent.ecdsaSign(hash) });
  psbt.finalizeAllInputs();
  const tx = psbt.extractTransaction();
  return { hex: tx.toHex(), txid: tx.getId(), amount, fee: change > 0n ? fee : total - amount, change };
}

async function main() {
  const addr = l1Address(underwriter);
  console.log(`underwriter Tachi account ${underwriter.pubKey}\nunderwriter signet L1 address ${addr}`);
  const vault = await createVault({ network: "signet", userPubkey: underwriter.compressed, validators: { endpoint: `${RPC_URL}/tachi_validators` } });
  verifyVaultP2tr(vault.p2tr);
  console.log(`Taurus vault (underwriter key + ${vault.nodeKeys.length} validator keys): ${vault.p2tr.address}`);

  // 1. L1: fund the vault
  if (!funding().l1Txid) {
    const utxos = await getJson(`${L1_API}/address/${addr}/utxo`);
    if (!utxos.length) {
      console.log(`\nNo signet coins at ${addr} yet.\n  1. Open https://faucet.tachibtc.com/signet (sign in with GitHub or X; it asks for a post on X)\n  2. Send signet BTC to ${addr}  (20,000 sats or more; 6,500 is the minimum)\n  3. Run this script again. Check arrival at ${L1_EXPLORER}/address/${addr}`);
      process.exit(2);
    }
    const built = buildFundingTx({ utxos, vaultScript: vault.p2tr.output, depositSats: BigInt(process.env.DEPOSIT_SATS || 20000), feeRate: Number(process.env.FEE_RATE || 2), agent: underwriter });
    let txid;
    try {
      const r = await fetch(`${L1_API}/tx`, { method: "POST", body: built.hex, signal: AbortSignal.timeout(20000) });
      txid = (await r.text()).trim();
      if (!r.ok) throw new Error(txid);
    } catch (e) {
      console.log(`mempool.space broadcast failed (${e.message.slice(0, 120)}), trying the Tachi bitcoin RPC proxy`);
      const r = await client.bitcoinRPC({ method: "sendrawtransaction", params: [built.hex] });
      if (r.error) throw new Error(`L1 broadcast failed: ${JSON.stringify(r.error)}`);
      txid = r.result;
    }
    if (txid !== built.txid) throw new Error(`unexpected txid from broadcast: ${txid}`);
    save({ l1Address: addr, vaultAddress: vault.p2tr.address, l1Txid: txid, l1Vout: 0, l1AmountSats: built.amount, l1FeeSats: built.fee });
    console.log(`L1 funding tx: ${sats(built.amount)} into the vault, fee ${built.fee}  ${L1_EXPLORER}/tx/${txid}`);
  }
  const f = funding();

  // 2. wait for one signet confirmation (blocks are about 10 minutes apart)
  if (!f.l1Confirmed) {
    process.stdout.write("waiting for 1 confirmation on signet");
    for (let i = 0; ; i++) {
      const st = await getJson(`${L1_API}/tx/${f.l1Txid}/status`).catch(() => ({}));
      if (st.confirmed) break;
      if (i > 120) throw new Error("\nstill unconfirmed after 60 minutes; run this script again later");
      process.stdout.write(".");
      await sleep(30000);
    }
    save({ l1Confirmed: true });
    console.log(" confirmed");
  }

  // 3. Tachi: DEPOSIT. Deposits are not idempotent, so sign once, keep the bytes and only ever resend those.
  if (!funding().depositCommitted) {
    let hexTx = funding().depositTxHex;
    if (!hexTx) {
      const draft = buildTachiTxDeposit({ userXOnly: Buffer.from(underwriter.pubKey, "hex"), amountSats: BigInt(f.l1AmountSats) - 1n, nonce: await client.getEvmNonce(underwriter.pubKey), feeSats: 1n });
      const signed = await signTachiTx(draft, tachiSigner(underwriter));
      hexTx = encodeTachiTx(signed).toString("hex");
      save({ depositTxHex: hexTx, depositTxHash: Buffer.from(tachiTxHash(signed)).toString("hex"), depositVtxo: vtxoIdFromDeposit(signed, 0).toString("hex"), depositSats: BigInt(f.l1AmountSats) - 1n });
    }
    await broadcastTachi(hexTx, "deposit");
    await waitFor("the deposit VTXO", async () => (await spendable(underwriter.pubKey)).total > 0n);
    save({ depositCommitted: true });
    console.log(`deposit committed: ${txLink(funding().depositTxHash)}`);
  }

  // 4. Tachi: give the buyer agent a float for gas
  if (!funding().buyerTransferHash) {
    const { coins } = await spendable(underwriter.pubKey);
    const tx = await signTachiTx(
      buildTachiTxLedgerTransfer({ senderXOnly: Buffer.from(underwriter.pubKey, "hex"), inputs: coins.map((c) => ({ vtxoId: Buffer.from(c.id, "hex"), valueSats: BigInt(c.amount) })), to: Buffer.from(buyer.pubKey, "hex"), amountSats: BigInt(process.env.BUYER_SATS || 1500), feeSats: 1n, nonce: await client.getEvmNonce(underwriter.pubKey) }),
      tachiSigner(underwriter),
    );
    await broadcastTachi(encodeTachiTx(tx).toString("hex"), "transfer to buyer");
    await waitFor("the buyer's VTXO", async () => (await spendable(buyer.pubKey)).total > 0n);
    save({ buyerTransferHash: Buffer.from(tachiTxHash(tx)).toString("hex") });
    console.log(`buyer funded: ${txLink(funding().buyerTransferHash)}`);
  }

  // 5. Tachi: register the vault so the L1 funding outpoint is tied to this account (best effort)
  if (!funding().vaultId && !process.env.SKIP_REGISTER) {
    try {
      const { coins } = await spendable(underwriter.pubKey);
      const c = coins.reduce((a, b) => (BigInt(a.amount) >= BigInt(b.amount) ? a : b));
      const reg = await registerVault({
        vault,
        outpoint: { fundingTxid: Buffer.from(f.l1Txid, "hex").reverse(), fundingVout: f.l1Vout },
        userSigner: tachiSigner(underwriter),
        inputs: [{ vtxoId: Buffer.from(c.id, "hex"), valueSats: BigInt(c.amount) }],
        outputs: [{ owner: Buffer.from(underwriter.pubKey, "hex"), amount: BigInt(c.amount) - 1n }],
        feeSats: 1n,
        broadcast: { url: `${RPC_URL}/tachi_txBroadcastSync` },
        confirm: { baseUrl: RPC_URL },
        name: "backstop-underwriter",
      });
      save({ vaultId: reg.vaultIdHex, vaultOpenHash: reg.broadcast.tendermintTxHash });
      console.log(`vault registered: ${reg.vaultIdHex}`);
    } catch (e) {
      console.log(`vault registration skipped (${e.message.slice(0, 200)}); gas funds are unaffected`);
    }
  }

  const [u, b] = await Promise.all([spendable(underwriter.pubKey), spendable(buyer.pubKey)]);
  console.log(`\nready: underwriter ${sats(u.total)}, buyer ${sats(b.total)} on Tachi. Next: node deploy.mjs`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
