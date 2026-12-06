// One end-to-end Backstop trade between two agents on Tachi (EVM on Bitcoin Signet).
//
//   buyer agent ──POST /quote──▶ underwriter agent        (HTTP, in this process on a random local port)
//        ◀── 402 Payment Required + signed quote ──┘
//   buyer verifies signer, collateral and price, then pays on-chain:
//        approve(vault, premium) + buyCover(quote, sig)  ──▶ BackstopVaultBTC on Tachi
//   buyer ──GET /policy/{id}  X-PAYMENT: <tx hash>──▶ underwriter checks the chain, returns the receipt
//   at expiry the keeper pushes the price and calls settle(id); the vault pays any claim.
//
// Usage: node flow.mjs [put|call] [notionalSats] [durationSec] [strikePct]
import http from "node:http";
import { ethers } from "ethers";
import { fairValue, realisedVol, bps, pct } from "../src/pricing.mjs";
import { MARKET, QUOTE_TUPLE, quoteDigest, jsonSafe, sats, sleep } from "./config.mjs";

export const POLICY = {
  minDuration: 30,
  maxDuration: 6 * 3600,
  maxNotional: 5_000_000, // sats (0.05 BTC)
  capPct: 0.1, // max payout as a share of notional
  maxPayoutShareOfFree: 0.25, // one policy may lock at most 25% of free collateral
  margin: 0.15,
  minRate: 0.0002, // 2 bps floor
  maxSnipeFraction: 0.004, // decline if the cover is already this deep in the money against the feed
  quoteTtl: 90,
};
const BUYER_TOLERANCE = 1.8; // buyer pays at most 1.8x its own fair value
const BUYER_FLOOR_RATE = 0.0004; // and never argues below 4 bps

/** One independent market view: live price and realised vol from Coinbase, settlement price from the on-chain feed. */
export async function snapshot(chain, feed) {
  const [live, closes, oracle] = await Promise.all([chain.liveSpot(), chain.minuteCloses().catch(() => []), chain.feedAnswer(feed)]);
  const volLong = realisedVol(closes, 60) ?? 0.8;
  const volShort = realisedVol(closes.slice(-30), 60) ?? volLong;
  // deviation 0: on Tachi the keeper reports the live price to the feed right before it settles, so
  // the payoff follows the live price (P(feed updates before expiry) = 1). On Hedera the Chainlink
  // feed only moves on a 0.5% deviation and the same model prices that staleness.
  return { live, oracle, sigma: Math.max(volShort, volLong, 0.2), regime: volShort > 1.8 * volLong ? "stress" : "calm", deviation: 0 };
}

/** Underwriter agent: decide whether to sell the cover and at what price, then sign the quote. */
export async function underwrite(chain, { vault, token, feed }, signer, req) {
  const isPut = req.side !== "call";
  const notional = Math.round(Number(req.notional));
  const duration = Math.round(Number(req.durationSec));
  const decline = (reason) => ({ ok: false, reason, rationale: `DECLINE ${req.side} ${notional} sats on ${MARKET.symbol}: ${reason}` });
  if (!ethers.isAddress(req.buyer)) return decline("buyer address missing");
  if (!(notional > 0) || notional > POLICY.maxNotional) return decline(`notional must be in (0, ${POLICY.maxNotional}] sats`);
  if (!(duration >= POLICY.minDuration && duration <= POLICY.maxDuration)) return decline(`duration must be ${POLICY.minDuration}-${POLICY.maxDuration}s`);

  const [m, balance, locked] = await Promise.all([snapshot(chain, feed), chain.read("TestSats", token, "balanceOf", [vault]), chain.read("BackstopVaultBTC", vault, "locked")]);
  const free = Number(balance - locked);
  const strike = m.live * (Number(req.strikePct || 100) / 100);
  const fv = fairValue({ live: m.live, oracle: m.oracle.price, strike, isPut, seconds: duration, sigma: m.sigma, deviation: m.deviation });

  const maxPayout = Math.floor(notional * POLICY.capPct);
  if (maxPayout > free * POLICY.maxPayoutShareOfFree) return decline(`max payout ${maxPayout} sats exceeds ${pct(POLICY.maxPayoutShareOfFree)} of free collateral (${free} sats)`);
  if (fv.stale > POLICY.maxSnipeFraction)
    return decline(`snipe: the on-chain feed is ${bps(Math.abs(fv.dev))} away from live and this cover is already ${bps(fv.stale)} in the money against it`);

  const utilisation = Number(balance) > 0 ? (Number(locked) + maxPayout) / Number(balance) : 1;
  const utilLoad = 0.5 * utilisation ** 2;
  const stressLoad = m.regime === "stress" ? 0.5 : 0;
  const loading = 1 + POLICY.margin + utilLoad + stressLoad;
  const rate = Math.max(fv.fair * loading, POLICY.minRate);
  const premium = Math.max(1, Math.ceil(notional * rate));

  const rationale =
    `QUOTE ${isPut ? "put" : "call"} ${notional} sats on ${MARKET.symbol}, ${duration}s, strike ${strike.toFixed(2)}: ` +
    `live ${m.live.toFixed(2)} vs on-chain feed ${m.oracle.price.toFixed(2)} (basis ${bps(fv.dev)}); vol ${pct(m.sigma)} (${m.regime}); ` +
    `fair ${bps(fv.fair)}; loading x${loading.toFixed(2)} (margin ${pct(POLICY.margin)}, utilisation ${pct(utilLoad)}, stress ${pct(stressLoad)}); ` +
    `premium ${premium} sats (${bps(rate)}), max payout ${maxPayout} sats.`;
  const quote = {
    buyer: req.buyer,
    feed,
    isPut,
    notional: BigInt(notional),
    premium: BigInt(premium),
    maxPayout: BigInt(maxPayout),
    strike: BigInt(Math.round(strike * 10 ** MARKET.decimals)),
    duration: BigInt(duration),
    validUntil: BigInt(Math.floor(Date.now() / 1000) + POLICY.quoteTtl),
    nonce: BigInt(ethers.hexlify(ethers.randomBytes(8))),
    rationale: ethers.id(rationale),
  };
  const sig = await signer.signMessage(ethers.getBytes(quoteDigest(vault, quote, chain.chainId)));
  return { ok: true, quote, sig, rationale, terms: { side: isPut ? "put" : "call", notional, premium, maxPayout, strike, duration, rate } };
}

/** Underwriter's HTTP face: 402 with a signed quote, then a receipt once the payment is on-chain. */
export function startUnderwriterServer(chain, d, signer, log) {
  const vaultIface = chain.iface("BackstopVaultBTC");
  const send = (res, code, body) => (res.writeHead(code, { "content-type": "application/json" }), res.end(JSON.stringify(jsonSafe(body))));
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "POST" && req.url === "/quote") {
        let raw = "";
        for await (const c of req) raw += c;
        const r = await underwrite(chain, d, signer, JSON.parse(raw || "{}"));
        log("underwriter", r.rationale);
        if (!r.ok) return send(res, 409, { error: "declined", reason: r.reason });
        return send(res, 402, {
          x402Version: 1,
          error: "payment required: pay the premium on-chain to open the policy",
          accepts: [{ scheme: "backstop-cover", network: "tachi:signet", chainId: chain.chainId, payTo: d.vault, asset: d.token, method: "approve(vault, premium) then buyCover(Quote,bytes)", amount: r.quote.premium, quote: r.quote, signature: r.sig, terms: r.terms, rationale: r.rationale, resource: "/policy/{id}" }],
        });
      }
      const m = req.url.match(/^\/policy\/(\d+)$/);
      if (req.method === "GET" && m) {
        const txHash = req.headers["x-payment"];
        if (!txHash) return send(res, 402, { error: "send the buyCover tx hash in X-PAYMENT" });
        const logs = await chain.receiptLogs(String(txHash));
        const bought = logs.filter((l) => l.address.toLowerCase() === d.vault.toLowerCase()).map((l) => { try { return vaultIface.parseLog(l); } catch { return null; } }).find((e) => e?.name === "CoverBought" && Number(e.args.id) === Number(m[1]));
        if (!bought) return send(res, 402, { error: "payment not found for this policy" });
        const a = bought.args;
        return send(res, 200, { policy: Number(a.id), buyer: a.buyer, side: a.isPut ? "put" : "call", notional: a.notional, premium: a.premium, maxPayout: a.maxPayout, strike: a.strike, expiry: a.expiry, rationale: a.rationale, paidIn: txHash });
      }
      send(res, 404, { error: "not found" });
    } catch (e) {
      send(res, 500, { error: e.message });
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}

/** Buyer agent: ask for a quote, check it three ways, pay on-chain, collect the receipt. */
export async function runBuyer(chain, buyer, url, { side, notional, durationSec, strikePct = 100 }, log) {
  const isPut = side !== "call";
  log("buyer", `Task: protect ${sats(notional)} against ${MARKET.symbol} ${isPut ? "falling" : "rising"} over the next ${durationSec}s. Asking the underwriter for a quote.`);
  const res = await fetch(`${url}/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ buyer: buyer.address, side, notional, durationSec, strikePct }) });
  const offer = await res.json();
  log("buyer", `HTTP ${res.status} from POST /quote`);
  if (res.status !== 402) return (log("buyer", `No offer: ${offer.reason || offer.error}`), { bought: false, reason: offer.reason || offer.error });
  const acc = offer.accepts[0];
  const q = acc.quote;
  const tuple = { ...q, notional: BigInt(q.notional), premium: BigInt(q.premium), maxPayout: BigInt(q.maxPayout), strike: BigInt(q.strike), duration: BigInt(q.duration), validUntil: BigInt(q.validUntil), nonce: BigInt(q.nonce) };
  const vault = acc.payTo;

  // 1. Is the quote really signed by the vault's underwriter key, and for me?
  const signer = ethers.verifyMessage(ethers.getBytes(quoteDigest(vault, tuple, chain.chainId)), acc.signature);
  const [onchainUnderwriter, token, locked] = await Promise.all([chain.read("BackstopVaultBTC", vault, "underwriter"), chain.read("BackstopVaultBTC", vault, "token"), chain.read("BackstopVaultBTC", vault, "locked")]);
  if (signer.toLowerCase() !== onchainUnderwriter.toLowerCase() || tuple.buyer.toLowerCase() !== buyer.address.toLowerCase()) return (log("buyer", `Quote signer ${signer} is not the vault's underwriter ${onchainUnderwriter}. Walking away.`), { bought: false, reason: "bad signer" });
  // 2. Can the vault actually pay? Read the collateral on-chain.
  const free = (await chain.read("TestSats", token, "balanceOf", [vault])) - locked;
  if (free < tuple.maxPayout) return (log("buyer", `Vault has ${sats(free)} free collateral, less than the ${sats(tuple.maxPayout)} max payout. Walking away.`), { bought: false, reason: "undercollateralised" });
  // 3. Is the price fair by my own numbers?
  const m = await snapshot(chain, tuple.feed);
  const strike = Number(tuple.strike) / 10 ** MARKET.decimals;
  const fv = fairValue({ live: m.live, oracle: m.oracle.price, strike, isPut, seconds: durationSec, sigma: m.sigma, deviation: m.deviation });
  const rate = Number(tuple.premium) / notional;
  const limit = Math.max(fv.fair * BUYER_TOLERANCE, BUYER_FLOOR_RATE);
  const strikeDrift = Math.abs(strike / ((m.live * strikePct) / 100) - 1);
  if (strikeDrift > 0.002) return (log("buyer", `Quoted strike ${strike.toFixed(2)} is ${bps(strikeDrift)} away from what I asked for. Walking away.`), { bought: false, reason: "strike drift" });
  if (rate > limit) return (log("buyer", `Offer is ${bps(rate)}; my own fair value is ${bps(fv.fair)} (vol ${pct(m.sigma)}), limit ${bps(limit)}. Too expensive, walking away.`), { bought: false, reason: "overpriced" });
  log("buyer", `Offer ${sats(tuple.premium)} (${bps(rate)}) vs my fair value ${bps(fv.fair)}, limit ${bps(limit)}. Signer verified, vault has ${sats(free)} free collateral. Paying.`);

  // 4. Pay the premium on-chain. The vault pulls it with transferFrom, so approve first.
  const approve = await chain.send(buyer, "TestSats", token, "approve", [vault, tuple.premium], "buyer approve premium");
  const buy = await chain.send(buyer, "BackstopVaultBTC", vault, "buyCover", [tuple, acc.signature], "buyer buyCover");
  const ev = buy.logs.map((l) => { try { return chain.iface("BackstopVaultBTC").parseLog(l); } catch { return null; } }).find((e) => e?.name === "CoverBought");
  const id = Number(ev.args.id);
  log("buyer", `Paid ${sats(tuple.premium)} premium. Policy #${id} is open: ${isPut ? "put" : "call"} ${sats(notional)} ${MARKET.symbol} @ ${strike.toFixed(2)}, expires ${new Date(Number(ev.args.expiry) * 1000).toISOString()}.`);

  // 5. Present the payment proof and collect the receipt.
  const r2 = await fetch(`${url}/policy/${id}`, { headers: { "x-payment": buy.hash } });
  const receipt = await r2.json();
  log("buyer", `HTTP ${r2.status} from GET /policy/${id} with X-PAYMENT: receipt ${r2.status === 200 ? "issued" : "refused: " + receipt.error}`);
  return { bought: true, id, approveTx: approve.hash, buyTx: buy.hash, premium: tuple.premium, strike, expiry: Number(ev.args.expiry), receipt, receiptStatus: r2.status };
}

/** Keeper: once the policy has expired, report the price and settle. Anyone may call settle. */
export async function settlePolicy(chain, keeper, d, id, expiry, log, pushPrice) {
  for (;;) {
    const left = expiry - (await chain.now());
    if (left < 0) break;
    log("keeper", `policy #${id} expires in ${left}s, waiting`);
    await sleep(Math.min(left + 1, 15) * 1000);
  }
  const push = pushPrice ? await pushPrice() : null;
  const tx = await chain.send(keeper, "BackstopVaultBTC", d.vault, "settle", [id], "keeper settle");
  const ev = tx.logs.map((l) => { try { return chain.iface("BackstopVaultBTC").parseLog(l); } catch { return null; } }).find((e) => e?.name === "CoverSettled");
  const price = Number(ev.args.settlePrice) / 10 ** MARKET.decimals;
  log("keeper", `Policy #${id} settled at ${price.toFixed(2)}: ${ev.args.payout > 0n ? `claim of ${sats(ev.args.payout)} paid to the buyer` : "expired out of the money, no claim"}.`);
  return { settleTx: tx.hash, pushTx: push?.hash, settlePrice: price, payout: ev.args.payout };
}

export async function runFlow(chain, agents, d, opts, pushPrice) {
  const log = (who, msg) => console.log(`[${who}] ${msg}`);
  const server = await startUnderwriterServer(chain, d, agents.underwriter.wallet, log);
  try {
    const bought = await runBuyer(chain, agents.buyer, server.url, opts, log);
    if (!bought.bought) return bought;
    const settled = await settlePolicy(chain, agents.underwriter, d, bought.id, bought.expiry, log, pushPrice);
    return { ...bought, ...settled };
  } finally {
    server.close();
  }
}

// ---- CLI: run against Tachi Signet ------------------------------------------------------------
if (import.meta.url === `file://${process.argv[1]}`) {
  const { tachiChain } = await import("./chain.mjs");
  const { loadAgents, loadState, saveState, txLink } = await import("./config.mjs");
  const { pushPrice } = await import("./oracle.mjs");
  const [side = "put", notional = "1000000", durationSec = "60", strikePct = "100"] = process.argv.slice(2);
  const d = loadState();
  if (!d.vault) throw new Error("not deployed: run `node deploy.mjs` first");
  const agents = loadAgents();
  const chain = tachiChain();
  console.log(`vault ${d.vault}  feed ${d.feed}  token ${d.token}`);
  const first = await pushPrice({ force: true });
  const out = await runFlow(chain, agents, d, { side, notional: Number(notional), durationSec: Number(durationSec), strikePct: Number(strikePct) }, () => pushPrice({ force: true }));
  if (out.bought) {
    const record = { at: new Date().toISOString(), side, notional: Number(notional), durationSec: Number(durationSec), policy: out.id, premium: out.premium, strike: out.strike, settlePrice: out.settlePrice, payout: out.payout, receiptStatus: out.receiptStatus, txs: { oraclePush: first?.hash, approve: out.approveTx, buyCover: out.buyTx, oraclePushAtExpiry: out.pushTx, settle: out.settleTx } };
    saveState({ flows: [...(d.flows || []), record] });
    console.log("\ntransactions:");
    for (const [k, h] of Object.entries(record.txs)) if (h) console.log(`  ${k.padEnd(20)} ${txLink(h)}`);
  } else console.log("no trade:", out.reason);
  process.exit(0);
}
