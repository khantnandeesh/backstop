// Writes two throwaway agent keys to tachi/.env.tachi (gitignored) and prints only public data.
import crypto from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import * as bitcoin from "bitcoinjs-lib";
import { readEnv, writeEnv, agentFromKey, addrLink } from "./config.mjs";

function evenYKey() {
  // A Tachi account is an x-only key (even y). Picking a secret whose point already has even y
  // lets the same secret sign ECDSA quotes that ecrecover maps to the agent's EVM address.
  for (;;) {
    const k = crypto.randomBytes(32);
    try {
      if (secp256k1.getPublicKey(k, true)[0] === 2) return k.toString("hex");
    } catch {}
  }
}
const env = readEnv();
let created = false;
for (const name of ["TACHI_UNDERWRITER_KEY", "TACHI_BUYER_KEY"]) {
  if (!env[name]) {
    env[name] = evenYKey();
    created = true;
  }
}
if (created) writeEnv(env);

/** Signet P2WPKH address of an agent key: where L1 signet coins are received before they enter Tachi. */
export const l1Address = (agent) => bitcoin.payments.p2wpkh({ pubkey: Buffer.from(agent.compressed, "hex"), network: bitcoin.networks.testnet }).address;

const show = (label, a) => console.log(`${label}\n  tachi account (x-only pubkey) ${a.pubKey}\n  evm address                  ${a.address}  ${addrLink(a.address)}\n  signet L1 address (p2wpkh)   ${l1Address(a)}`);
if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(created ? "wrote new keys to tachi/.env.tachi" : "keys already present in tachi/.env.tachi");
  show("underwriter agent", agentFromKey(env.TACHI_UNDERWRITER_KEY));
  show("buyer agent", agentFromKey(env.TACHI_BUYER_KEY));
  console.log(`\nFund the underwriter: send signet BTC (20,000 sats is plenty) to ${l1Address(agentFromKey(env.TACHI_UNDERWRITER_KEY))}\n  faucet: https://faucet.tachibtc.com/signet  (sign-in and a post on X are required)\nthen run: node fund.mjs`);
}
