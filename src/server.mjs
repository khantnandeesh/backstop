// Underwriter service: quote endpoint (HTTP 402 handshake), keeper that settles expired policies,
// and the dashboard API.
import express from "express";
import fs from "node:fs";
import { ethers } from "ethers";
import { gasFor, provider, vaultArtifact, FEEDS, fromUnits, balanceOf, jsonSafe, PORT, EXPLORER, CHAIN_ID, IS_HEDERA } from "./config.mjs";
import { snapshot } from "./market.mjs";
import { underwrite } from "./underwriter.mjs";
import { runBuyer } from "./buyer.mjs";
import { audit, auditInfo } from "./audit.mjs";
import { mountRiskFeed } from "./x402.mjs";

const VAULT = process.env.VAULT_ADDRESS;
if (!VAULT) throw new Error("VAULT_ADDRESS not set. Run: npm run deploy");
const underwriter = new ethers.Wallet(process.env.UNDERWRITER_KEY, provider);
const buyerWallet = process.env.BUYER_KEY ? new ethers.Wallet(process.env.BUYER_KEY, provider) : null;
const underwriterTx = new ethers.NonceManager(underwriter);
const vault = new ethers.Contract(VAULT, vaultArtifact().abi, underwriterTx);
const symbolOf = (feed) => Object.keys(FEEDS).find((s) => FEEDS[s].feed.toLowerCase() === feed.toLowerCase()) || feed;

// ---- persisted off-chain memory (rationales, tx hashes, log) ----
const DB_FILE = new URL(`../data-${CHAIN_ID}.json`, import.meta.url);
const db = fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, "utf8")) : { rationales: {}, buyTx: {}, settleTx: {}, log: [] };
const save = () => fs.writeFileSync(DB_FILE, JSON.stringify(db));
function log(e) {
  e.t ||= Date.now();
  db.log.push(e);
  if (db.log.length > 300) db.log.shift();
  save();
  console.log(`[${e.agent}] ${e.kind}: ${e.msg}${e.tx ? "  tx " + e.tx : ""}`);
  audit(e).catch(() => {});
}

// ---- on-chain book ----
const state = { policies: [], vault: {}, markets: {}, agents: {}, busy: false };
async function refreshBook() {
  const n = Number(await vault.policyCount());
  for (let i = 0; i < n; i++) {
    if (state.policies[i]?.status === "settled") continue;
    const p = await vault.policies(i);
    const sym = symbolOf(p.feed);
    const dec = FEEDS[sym]?.decimals ?? 8;
    state.policies[i] = {
      id: i, buyer: p.buyer, symbol: sym, side: p.isPut ? "put" : "call",
      notional: fromUnits(p.notional), premium: fromUnits(p.premium), maxPayout: fromUnits(p.maxPayout),
      strike: Number(p.strike) / 10 ** dec, start: Number(p.start), expiry: Number(p.expiry),
      status: p.settled ? "settled" : "open",
      settlePrice: p.settled ? Number(p.settlePrice) / 10 ** dec : null,
      payout: p.settled ? fromUnits(p.payout) : null,
      buyTx: db.buyTx[i] || null, settleTx: db.settleTx[i] || null,
      rationale: db.rationales[p.rationale] || null,
    };
  }
  const [bal, locked, earned, paid] = await Promise.all([balanceOf(VAULT), vault.locked(), vault.premiumsEarned(), vault.claimsPaid()]);
  const exposure = {};
  for (const p of state.policies) if (p.status === "open") exposure[p.symbol] = (exposure[p.symbol] || 0) + (p.side === "put" ? p.notional : -p.notional);
  state.vault = {
    address: VAULT, collateral: bal, locked: fromUnits(locked), free: bal - fromUnits(locked),
    premiumsEarned: fromUnits(earned), claimsPaid: fromUnits(paid), exposure,
    netPutExposure: Object.values(exposure).reduce((a, b) => a + b, 0), policyCount: n,
  };
  state.agents = {
    underwriter: { address: underwriter.address, balance: await balanceOf(underwriter.address) },
    buyer: buyerWallet ? { address: buyerWallet.address, balance: await balanceOf(buyerWallet.address) } : null,
  };
}
async function refreshMarkets() {
  for (const s of Object.keys(FEEDS)) {
    try { state.markets[s] = await snapshot(s); } catch (e) { console.error("market", s, e.message); }
  }
}

// ---- keeper: settle anything that has expired ----
let keeping = false;
async function keeper() {
  if (keeping) return;
  keeping = true;
  try {
    const now = Math.floor(Date.now() / 1000);
    for (const p of state.policies) {
      if (p.status !== "open" || now < p.expiry + 3) continue;
      try {
        const tx = await vault.settle(p.id, await gasFor(vault.settle, [p.id]));
        await tx.wait();
        db.settleTx[p.id] = tx.hash;
        save();
        await refreshBook();
        const s = state.policies[p.id];
        log({
          agent: "keeper", kind: "settle", tx: tx.hash,
          msg: s.payout > 0
            ? `Policy #${p.id} settled at oracle price ${s.settlePrice.toPrecision(6)} vs strike ${s.strike.toPrecision(6)}: claim of ${s.payout.toFixed(4)} paid to the buyer by the vault.`
            : `Policy #${p.id} settled at oracle price ${s.settlePrice.toPrecision(6)} vs strike ${s.strike.toPrecision(6)}: no claim, the vault keeps the ${s.premium.toFixed(4)} premium.`,
        });
      } catch (e) {
        underwriterTx.reset();
        if (!/not expired/.test(e.message)) log({ agent: "keeper", kind: "error", msg: `settle #${p.id} failed: ${e.shortMessage || e.message}` });
      }
    }
  } finally { keeping = false; }
}

// ---- HTTP ----
const app = express();
app.use(express.json());
app.use(express.static(new URL("../web", import.meta.url).pathname));
// The hosted, backend-free dashboard (web/chain.mjs) prices requests with the same module the agents use.
app.get("/pricing.mjs", (_, res) => res.sendFile(new URL("./pricing.mjs", import.meta.url).pathname));
// Paid risk feed for other agents: genuine x402 on Hedera, settled in HBAR through a facilitator.
if (IS_HEDERA) mountRiskFeed(app, { log });

// Quote endpoint. 402 = here is a signed offer, pay it on-chain to open the policy.
app.post("/quote", async (req, res) => {
  try {
    await refreshBook();
    const history = state.policies.filter((p) => p.status === "settled").slice(-8)
      .map((p) => ({ market: p.symbol, side: p.side, notional: p.notional, premium: p.premium, payout: p.payout, strike: p.strike, settlePrice: p.settlePrice, durationSeconds: p.expiry - p.start }));
    const r = await underwrite(req.body, { ...state.vault, history }, underwriter, VAULT);
    if (!r.ok) {
      log({ agent: "underwriter", kind: "decline", msg: r.rationale });
      return res.status(422).json({ error: "declined", reason: r.reason });
    }
    db.rationales[r.quote.rationale] = r.rationale;
    log({ agent: "underwriter", kind: "quote", msg: r.rationale });
    res.status(402).json(jsonSafe({
      x402Version: 1,
      error: "payment required: pay the premium to open the policy",
      accepts: [{
        scheme: "backstop-cover", network: IS_HEDERA ? "hedera-testnet" : `eip155:${CHAIN_ID}`,
        payTo: VAULT, method: "buyCover(Quote,bytes)", amount: r.quote.premium, asset: "native",
        quote: r.quote, signature: r.sig, terms: r.terms, rationale: r.rationale, resource: "/policy/{id}",
      }],
    }));
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Policy receipt. The payment proof is the buyCover transaction hash.
app.get("/policy/:id", async (req, res) => {
  const id = Number(req.params.id);
  const txHash = req.get("x-payment");
  if (!txHash) return res.status(402).json({ error: "send the buyCover tx hash in X-PAYMENT" });
  try {
    const rc = await provider.getTransactionReceipt(txHash);
    const ok = rc && rc.status === 1 && rc.logs.some((l) => { try { const e = vault.interface.parseLog(l); return e?.name === "CoverBought" && Number(e.args.id) === id; } catch { return false; } });
    if (!ok) return res.status(402).json({ error: "payment not found for this policy" });
    db.buyTx[id] = txHash;
    save();
    await refreshBook();
    res.json({ policy: state.policies[id], paid: true, tx: txHash });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/state", (req, res) => {
  const sym = req.query.symbol && FEEDS[req.query.symbol] ? req.query.symbol : Object.keys(FEEDS)[0];
  const m = state.markets[sym];
  res.json({
    network: { name: IS_HEDERA ? "hedera-testnet" : "local", chainId: CHAIN_ID, explorer: EXPLORER, unit: IS_HEDERA ? "HBAR" : "ETH" },
    vault: state.vault,
    market: m ? { symbol: sym, price: m.live, oracle: m.oracle.price, oracleUpdatedAt: m.oracle.updatedAt, volShort: m.volShort, volLong: m.volLong, regime: m.regime, history: m.history } : null,
    markets: Object.fromEntries(Object.entries(state.markets).map(([s, x]) => [s, { price: x.live, oracle: x.oracle.price, oracleUpdatedAt: x.oracle.updatedAt, vol: x.sigma, regime: x.regime }])),
    agents: state.agents,
    policies: state.policies,
    log: db.log.slice(-120),
    audit: auditInfo(),
    busy: state.busy,
  });
});

// Demo control: wake the buyer agent with a task. It still talks to the underwriter only over HTTP.
app.post("/api/demo/run", async (req, res) => {
  if (!buyerWallet) return res.status(400).json({ error: "BUYER_KEY not set" });
  if (state.busy) return res.status(409).json({ error: "buyer agent is busy" });
  state.busy = true;
  res.json({ ok: true });
  try {
    await runBuyer({ ...req.body, notional: Number(req.body.notional || 50), durationSec: Number(req.body.durationSec || 600), wallet: buyerWallet, log });
  } catch (e) {
    log({ agent: "buyer", kind: "error", msg: e.shortMessage || e.message });
  } finally { state.busy = false; refreshBook().catch(() => {}); }
});

await Promise.all([refreshBook(), refreshMarkets()]);
setInterval(() => refreshBook().then(keeper).catch((e) => console.error("book", e.message)), Number(process.env.BOOK_MS || 6000));
setInterval(() => refreshMarkets(), Number(process.env.MARKET_MS || 8000));
app.listen(PORT, () => console.log(`Backstop underwriter on http://localhost:${PORT}  vault ${VAULT}  underwriter ${underwriter.address}`));
