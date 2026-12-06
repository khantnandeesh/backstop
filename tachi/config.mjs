// Shared settings and helpers for Backstop on Tachi (EVM on Bitcoin Signet).
// Nothing here touches the Hedera deployment or ../src/config.mjs.
import fs from "node:fs";
import { ethers } from "ethers";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import {
  TachiClient,
  buildCallTx,
  buildDeployTx,
  signEVMTx,
  evmTxHash,
  maxGasFeeSats,
  evmAddressFromPubKey,
  EVM_CHAIN_ID,
  MAX_GAS_PER_EVM_CALL,
} from "@tachibtc/tachi-sdk-ts";

export const RPC_URL = process.env.TACHI_RPC || "https://rpc-signet.tachibtc.com";
export const EXPLORER = "https://signet.tachibtcscan.com";
export const L1_API = "https://mempool.space/signet/api";
export const L1_EXPLORER = "https://mempool.space/signet";
export const CHAIN_ID = EVM_CHAIN_ID; // 0x54434849 "TCHI"
export const DECIMALS = 8; // token units are sats
export const MARKET = { symbol: "BTC/USD", product: "BTC-USD", decimals: 8, deviation: 0.005 };
export const txLink = (hash) => `${EXPLORER}/tx/${hash}`;
export const addrLink = (a) => `${EXPLORER}/address/${a}`;

export const client = new TachiClient({ baseUrl: RPC_URL });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const hex = (b) => Buffer.from(b).toString("hex");
export const jsonSafe = (o) => JSON.parse(JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
export const sats = (x) => `${BigInt(x).toLocaleString("en-US")} sats`;

// ---- keys -------------------------------------------------------------------------------
const ENV_FILE = new URL("./.env.tachi", import.meta.url);
export function readEnv() {
  if (!fs.existsSync(ENV_FILE)) return {};
  return Object.fromEntries(
    fs.readFileSync(ENV_FILE, "utf8").split("\n").filter((l) => l.includes("=") && !l.startsWith("#")).map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]),
  );
}
export function writeEnv(env) {
  fs.writeFileSync(ENV_FILE, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
}

/**
 * One agent identity. A Tachi account is an x-only secp256k1 key: it owns VTXOs (sats that pay
 * for gas), signs transactions with BIP-340 Schnorr, and its EVM address is the Ethereum address
 * of the even-y point. Keys are generated with even y (see keys.mjs) so that the same secret also
 * produces ECDSA signatures that `ecrecover` maps to that EVM address (used for signed quotes).
 */
export function agentFromKey(privHex) {
  const priv = Uint8Array.from(Buffer.from(privHex, "hex"));
  const compressed = secp256k1.getPublicKey(priv, true);
  if (compressed[0] !== 2) throw new Error("agent key must have an even-y public key (run keys.mjs)");
  const pubKey = hex(schnorr.getPublicKey(priv));
  const wallet = new ethers.Wallet("0x" + privHex);
  const address = evmAddressFromPubKey(pubKey);
  if (address.toLowerCase() !== wallet.address.toLowerCase()) throw new Error("EVM address mismatch between Tachi and ECDSA derivation");
  return {
    pubKey, // x-only hex: the Tachi account, owner of the VTXOs
    compressed: hex(compressed),
    address: wallet.address, // msg.sender inside the EVM
    wallet, // ECDSA signer for off-chain quote signatures
    schnorrSign: (digest) => schnorr.sign(digest, priv),
    // 64-byte low-S ECDSA (r || s), for the Bitcoin L1 funding transaction (P2WPKH input)
    ecdsaSign: (digest) => {
      const sig = wallet.signingKey.sign(digest);
      return Buffer.concat([ethers.getBytes(sig.r), ethers.getBytes(sig.s)]);
    },
  };
}
export function loadAgents() {
  const env = readEnv();
  if (!env.TACHI_UNDERWRITER_KEY || !env.TACHI_BUYER_KEY) throw new Error("no keys: run `node keys.mjs` first");
  return { underwriter: agentFromKey(env.TACHI_UNDERWRITER_KEY), buyer: agentFromKey(env.TACHI_BUYER_KEY) };
}

// ---- deployment record --------------------------------------------------------------------
const STATE_FILE = new URL("./deployments.json", import.meta.url);
export const loadState = () => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : {});
export function saveState(patch) {
  const s = { ...loadState(), ...patch };
  fs.writeFileSync(STATE_FILE, JSON.stringify(jsonSafe(s), null, 1) + "\n");
  return s;
}
export const artifact = (name) => JSON.parse(fs.readFileSync(new URL(`./build/${name}.json`, import.meta.url), "utf8"));
export const iface = (name) => new ethers.Interface(artifact(name).abi);

// ---- sats (VTXOs) -----------------------------------------------------------------------
export async function spendable(pubKey) {
  const { vtxos } = await client.getAddressVtxos(pubKey);
  const coins = (vtxos || []).filter((v) => !v.spent && !v.locked);
  return { coins, ids: coins.map((v) => v.id), total: coins.reduce((s, v) => s + BigInt(v.amount), 0n) };
}

// ---- EVM ----------------------------------------------------------------------------------
/** evmCall with a short back-off: the endpoint is rate limited to about 60 calls a minute per IP. */
async function evmCall(req) {
  for (let i = 0; ; i++) {
    try {
      return await client.evmCall(req);
    } catch (e) {
      if (i >= 5 || !/429|rate|timed out|50[234]/i.test(e.message)) throw e;
      await sleep(5000);
    }
  }
}
async function waitForReceipt(hash, seconds = 120) {
  for (let i = 0; i < seconds; i++) {
    try {
      return await client.getEvmReceipt(hash);
    } catch {
      await sleep(1000);
    }
  }
  throw new Error(`no receipt for ${hash} after ${seconds}s`);
}

/**
 * Send one EVM transaction the Tachi way: simulate to size the gas, spend the agent's VTXOs to
 * pay for it (gasLimit x gasPrice / 1000 sats, unused gas comes back as a refund VTXO), sign with
 * Schnorr, broadcast, wait for the receipt. `build` is {initCode} for a deploy or {to, data}.
 */
export async function sendEvm(agent, build, label = "") {
  const isDeploy = "initCode" in build;
  const sim = await evmCall(isDeploy ? { from: agent.address, data: build.initCode } : { from: agent.address, to: build.to, data: build.data });
  if (sim.status !== 1) throw new Error(`${label} simulation failed: ${sim.error || ""} ${decodeRevert(sim.return_data)}`);
  let gasLimit = BigInt(Math.ceil(sim.gas_used * 1.2));
  if (gasLimit > MAX_GAS_PER_EVM_CALL) gasLimit = MAX_GAS_PER_EVM_CALL;
  const fee = maxGasFeeSats({ gasLimit, gasPrice: 1n });
  let { ids, total } = await spendable(agent.pubKey);
  for (let i = 0; i < 5 && total <= fee; i++) {
    await sleep(2000); // change and refund VTXOs of the previous transaction may take a block to show up
    ({ ids, total } = await spendable(agent.pubKey));
  }
  if (total <= fee) throw new Error(`${label}: ${agent.address} holds ${total} sats, needs more than ${fee} for gas`);
  const common = { inputs: ids, outputs: [{ owner: agent.pubKey, amount: total - fee }], pubKey: agent.pubKey, nonce: await client.getEvmNonce(agent.pubKey), gasLimit, gasPrice: 1n };
  const tx = await signEVMTx(isDeploy ? buildDeployTx({ ...common, initCode: build.initCode }) : buildCallTx({ ...common, to: build.to, data: build.data }), agent.schnorrSign);
  const hash = await evmTxHash(tx);
  const res = await client.sendEvmTx(tx);
  if (res?.result?.code !== 0) throw new Error(`${label} rejected: ${res?.result?.log || JSON.stringify(res)}`);
  const receipt = await waitForReceipt(hash);
  if (receipt.status !== 1) throw new Error(`${label} failed on-chain: ${receipt.error || ""} ${decodeRevert(receipt.return_data)} ${txLink(hash)}`);
  console.log(`  ${label || (isDeploy ? "deploy" : "call")}: gas ${receipt.gas_used}, fee ${receipt.fee_sats ?? "?"} sats  ${txLink(hash)}`);
  return { hash, receipt, link: txLink(hash) };
}
/** Deploy a compiled contract with constructor args. */
export async function deployContract(agent, name, args = [], label = `deploy ${name}`) {
  const a = artifact(name);
  const initCode = ethers.concat([a.bytecode, new ethers.Interface(a.abi).encodeDeploy(args)]);
  const out = await sendEvm(agent, { initCode }, label);
  return { ...out, address: ethers.getAddress(out.receipt.contract_address) };
}
/** State-changing call. */
export const callContract = (agent, name, to, fn, args = [], label = fn) => sendEvm(agent, { to, data: iface(name).encodeFunctionData(fn, args) }, label);
/** Free read against committed state (like eth_call). Rate limited to about 60 a minute per IP. */
export async function read(name, to, fn, args = [], from) {
  const i = iface(name);
  const res = await evmCall({ ...(from ? { from } : {}), to, data: i.encodeFunctionData(fn, args) });
  if (res.status !== 1) throw new Error(`${fn} reverted: ${res.error || ""} ${decodeRevert(res.return_data)}`);
  const out = i.decodeFunctionResult(fn, res.return_data);
  return out.length === 1 ? out[0] : out;
}
export function decodeRevert(data) {
  if (!data || data === "0x") return "";
  try {
    return iface("BackstopVaultBTC").parseError(data)?.name || data;
  } catch {
    try {
      return ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + data.slice(10))[0];
    } catch {
      return data;
    }
  }
}

// ---- quotes (same shape as the Hedera vault) ------------------------------------------------
export const QUOTE_TUPLE =
  "tuple(address buyer,address feed,bool isPut,uint256 notional,uint256 premium,uint256 maxPayout,int256 strike,uint64 duration,uint64 validUntil,uint256 nonce,bytes32 rationale)";
export function quoteDigest(vault, q, chainId = CHAIN_ID) {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "address", QUOTE_TUPLE], [chainId, vault, q]));
}

// ---- market data ------------------------------------------------------------------------------
const UA = { "User-Agent": "backstop-agent" };
export async function getJson(url, init = {}) {
  const r = await fetch(url, { ...init, headers: { ...UA, ...(init.headers || {}) }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${url} -> ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
export const liveSpot = async () => Number((await getJson(`https://api.coinbase.com/v2/prices/${MARKET.product}/spot`)).data.amount);
export async function minuteCloses(n = 300) {
  const c = await getJson(`https://api.exchange.coinbase.com/products/${MARKET.product}/candles?granularity=60`);
  return c.slice(0, n).reverse().map((k) => k[4]);
}
export async function feedAnswer(feed) {
  const [, answer, , updatedAt] = await read("ReportedFeed", feed, "latestRoundData");
  return { price: Number(answer) / 10 ** MARKET.decimals, raw: answer, updatedAt: Number(updatedAt) };
}
