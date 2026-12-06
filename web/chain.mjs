// The dashboard without a backend. Builds the same state the server's /api/state returns, but reads it
// in the browser from public endpoints: the Hedera mirror node (vault contract, Chainlink feeds,
// balances, contract events, HCS audit topic) and Coinbase (live price). This is what the hosted page
// uses; `preview` prices a request with the underwriter's own guardrails and model.
import { assess, realisedVol, POLICY } from "./pricing.mjs";

const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
const DEPLOYMENT = {
  network: { name: "hedera-testnet", chainId: 296, explorer: "https://hashscan.io/testnet", unit: "HBAR" },
  vault: "0xcC43630CCCec3d73481abd253887e35B83B4F75F",
  auditTopic: "0.0.11759412",
  feeds: {
    "HBAR/USD": { feed: "0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a", product: "HBAR-USD", decimals: 8, deviation: 0.005 },
    "BTC/USD": { feed: "0x058fE79CB5775d4b167920Ca6036B824805A9ABd", product: "BTC-USD", decimals: 8, deviation: 0.005 },
    "ETH/USD": { feed: "0xb9d461e0b962aF219866aDfA7DD19C52bB9871b9", product: "ETH-USD", decimals: 8, deviation: 0.005 },
  },
};
// First four bytes of keccak256(signature) for the calls, and the full hash for the events.
const SELECTOR = {
  policyCount: "0xde54d429", locked: "0xcf309012", premiumsEarned: "0x6342b82c", claimsPaid: "0x99109617",
  policies: "0xd3e89483", underwriter: "0xf00db260", latestRoundData: "0xfeaf968c",
};
const EVENT = {
  bought: "0xf6fa88a392d304ec74a471965f605e3342bb55344fb9ce382f9647002c35d0a2",
  settled: "0x5f5f61e346a4efcc49e93ddc4e416dd8feb671976b5468ebb29cfc84ca0cfea2",
};
const TINYBAR = 1e8;

async function getJson(url, init) {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}
/** eth_call through the mirror node; returns the result as 32-byte words. */
async function call(to, data) {
  const { result } = await getJson(`${MIRROR}/contracts/call`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to, data, block: "latest" }),
  });
  return result.slice(2).match(/.{64}/g).map((w) => BigInt("0x" + w));
}
const address = (word) => "0x" + word.toString(16).padStart(40, "0");
const balanceOf = async (addr) => (await getJson(`${MIRROR}/accounts/${addr}`)).balance.balance / TINYBAR;
const symbolOf = (feed) => Object.keys(DEPLOYMENT.feeds).find((s) => DEPLOYMENT.feeds[s].feed.toLowerCase() === feed.toLowerCase()) || feed;

// ---- policies: settled ones never change, so they are read once ----
const policies = [];
async function readPolicies(n) {
  await Promise.all(Array.from({ length: n }, async (_, i) => {
    if (policies[i]?.status === "settled") return;
    const w = await call(DEPLOYMENT.vault, SELECTOR.policies + i.toString(16).padStart(64, "0"));
    const symbol = symbolOf(address(w[1]));
    const scale = 10 ** (DEPLOYMENT.feeds[symbol]?.decimals ?? 8);
    const settled = w[3] === 1n;
    policies[i] = {
      id: i, buyer: address(w[0]), symbol, side: w[2] === 1n ? "put" : "call",
      notional: Number(w[6]) / TINYBAR, premium: Number(w[7]) / TINYBAR, maxPayout: Number(w[8]) / TINYBAR,
      strike: Number(w[9]) / scale, start: Number(w[4]), expiry: Number(w[5]),
      status: settled ? "settled" : "open",
      settlePrice: settled ? Number(w[10]) / scale : null, payout: settled ? Number(w[11]) / TINYBAR : null,
      buyTx: policies[i]?.buyTx || null, settleTx: null, rationale: null,
    };
  }));
}

// ---- the vault's events give each policy its purchase and settlement transactions ----
async function readTransactions() {
  if (policies.every((p) => p.buyTx && (p.status === "open" || p.settleTx))) return;
  let next = `/api/v1/contracts/${DEPLOYMENT.vault}/results/logs?order=asc&limit=100`;
  while (next) {
    const page = await getJson(new URL(next, MIRROR).href);
    for (const l of page.logs) {
      const p = policies[Number(BigInt(l.topics[1] ?? 0))];
      if (!p) continue;
      if (l.topics[0] === EVENT.bought) p.buyTx = l.transaction_hash;
      if (l.topics[0] === EVENT.settled) p.settleTx = l.transaction_hash;
    }
    next = page.links?.next;
  }
}

// ---- the agents' decision log, read back from the HCS audit topic ----
const log = [];
let lastSequence = 0;
/** The agents cap a record at 1000 characters, which can cut the JSON short. Recover what is there. */
function parseRecord(text) {
  try { return JSON.parse(text); } catch {}
  const m = /^\{"t":(\d+),"agent":"([^"]*)","kind":"([^"]*)","msg":"([\s\S]*)$/.exec(text);
  if (!m) return null;
  try { return { t: Number(m[1]), agent: m[2], kind: m[3], msg: JSON.parse(`"${m[4].replace(/\\(u[0-9a-fA-F]{0,3})?$/, "")}"`) + "…" }; } catch { return null; }
}
async function readLog() {
  const topic = `/api/v1/topics/${DEPLOYMENT.auditTopic}/messages`;
  // First load: the newest 100. After that: only what was appended since.
  let next = lastSequence ? `${topic}?order=asc&limit=100&sequencenumber=gt:${lastSequence}` : `${topic}?order=desc&limit=100`;
  const fresh = [];
  while (next) {
    const page = await getJson(new URL(next, MIRROR).href);
    fresh.push(...page.messages);
    next = lastSequence ? page.links?.next : null;
  }
  fresh.sort((a, b) => a.sequence_number - b.sequence_number);
  for (const m of fresh) {
    lastSequence = m.sequence_number;
    const record = parseRecord(new TextDecoder().decode(Uint8Array.from(atob(m.message), (c) => c.charCodeAt(0))));
    if (record) log.push(record);
  }
  if (log.length > 120) log.splice(0, log.length - 120);
}
/** A policy stores only the hash of its rationale. The text is the underwriter's quote record just before the purchase. */
function attachRationales() {
  for (const p of policies) {
    if (p.rationale) continue;
    const head = `QUOTE ${p.side} ${p.notional} on ${p.symbol},`;
    const quote = log.filter((e) => e.kind === "quote" && e.msg.startsWith(head) && e.t <= (p.start + 5) * 1000).pop();
    if (quote) p.rationale = quote.msg;
  }
}

// ---- markets: live price from Coinbase, oracle answer from the Chainlink feed ----
const candles = {};
async function minuteCloses(product) {
  const c = candles[product];
  if (c && Date.now() - c.at < 30_000) return c.closes;
  const rows = await getJson(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=60`);
  const closes = rows.slice(0, 300).reverse().map((k) => ({ t: k[0], p: k[4] }));
  candles[product] = { at: Date.now(), closes };
  return closes;
}
/** Same view of a market that src/market.mjs gives each agent. */
async function snapshot(symbol) {
  const f = DEPLOYMENT.feeds[symbol];
  const [spot, closes, round] = await Promise.all([
    getJson(`https://api.coinbase.com/v2/prices/${f.product}/spot`),
    minuteCloses(f.product).catch(() => []),
    call(f.feed, SELECTOR.latestRoundData),
  ]);
  const ps = closes.map((c) => c.p);
  const volLong = realisedVol(ps, 60) ?? 0.8;
  const volShort = realisedVol(ps.slice(-30), 60) ?? volLong;
  return {
    symbol, live: Number(spot.data.amount), oracle: { price: Number(round[1]) / 10 ** f.decimals, updatedAt: Number(round[3]) },
    volShort, volLong, sigma: Math.max(volShort, volLong, 0.2), regime: volShort > 1.8 * volLong ? "stress" : "calm",
    deviation: f.deviation, history: closes,
  };
}

let latest = null; // last markets and book read, for preview()

/** The dashboard state, in the shape of the server's /api/state. */
export async function readState(symbol) {
  const symbols = Object.keys(DEPLOYMENT.feeds);
  const sym = symbols.includes(symbol) ? symbol : symbols[0];
  const [[count], [locked], [earned], [paid], [underwriter], collateral, markets] = await Promise.all([
    ...["policyCount", "locked", "premiumsEarned", "claimsPaid", "underwriter"].map((f) => call(DEPLOYMENT.vault, SELECTOR[f])),
    balanceOf(DEPLOYMENT.vault),
    Promise.all(symbols.map((s) => snapshot(s).catch(() => null))),
    readLog().catch(() => {}),
  ]);
  await readPolicies(Number(count));
  await readTransactions().catch(() => {});
  attachRationales();

  const exposure = {};
  for (const p of policies) if (p.status === "open") exposure[p.symbol] = (exposure[p.symbol] || 0) + (p.side === "put" ? p.notional : -p.notional);
  const vault = {
    address: DEPLOYMENT.vault, collateral, locked: Number(locked) / TINYBAR, free: collateral - Number(locked) / TINYBAR,
    premiumsEarned: Number(earned) / TINYBAR, claimsPaid: Number(paid) / TINYBAR, exposure,
    netPutExposure: Object.values(exposure).reduce((a, b) => a + b, 0), policyCount: Number(count),
  };
  const buyer = policies.at(-1)?.buyer;
  const [underwriterBalance, buyerBalance] = await Promise.all([balanceOf(address(underwriter)), buyer ? balanceOf(buyer) : null]);
  const bySymbol = Object.fromEntries(symbols.map((s, i) => [s, markets[i]]).filter(([, m]) => m));
  latest = { markets: bySymbol, vault };
  const m = bySymbol[sym];
  return {
    network: DEPLOYMENT.network,
    vault,
    market: m ? { symbol: sym, price: m.live, oracle: m.oracle.price, oracleUpdatedAt: m.oracle.updatedAt, volShort: m.volShort, volLong: m.volLong, regime: m.regime, history: m.history } : null,
    markets: Object.fromEntries(Object.entries(bySymbol).map(([s, x]) => [s, { price: x.live, oracle: x.oracle.price, oracleUpdatedAt: x.oracle.updatedAt, vol: x.sigma, regime: x.regime }])),
    agents: { underwriter: { address: address(underwriter), balance: underwriterBalance }, buyer: buyer ? { address: buyer, balance: buyerBalance } : null },
    policies,
    log,
    audit: { topicId: DEPLOYMENT.auditTopic, messages: lastSequence, error: null },
    busy: false,
  };
}

/**
 * What the underwriter's guardrails and pricing model answer to a request, on the data just read.
 * Nothing is signed or sent. The LLM review and the on-chain purchase happen only when the agents run.
 * @param req { symbol, side, notional, durationSec, strikePct }
 */
export function preview(req) {
  const m = latest?.markets[req.symbol];
  if (!m) return { ok: false, reason: `no market data for ${req.symbol} yet` };
  const a = assess(req, m, latest.vault);
  if (!a.ok) return a;
  const rate = Math.max(a.fv.fair * a.loading, POLICY.minRate);
  return { ...a, rate, premium: a.notional * rate, market: m };
}
