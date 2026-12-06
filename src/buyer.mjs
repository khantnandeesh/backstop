// Buyer agent: wants price cover for a position, shops the underwriter over HTTP (402 handshake),
// checks the offer against its own model and the vault's on-chain solvency, then pays on-chain.
import { ethers } from "ethers";
import { IS_HEDERA, gasFor, provider, vaultArtifact, FEEDS, fromUnits, toValue, quoteDigest, PORT, VALUE_SCALE } from "./config.mjs";
import { snapshot } from "./market.mjs";
import { fairValue, bps, pct } from "./pricing.mjs";
import { buyRiskFeed } from "./x402.mjs";
import { llmEnabled, buyerJudgement } from "./brain.mjs";

const TOLERANCE = 1.8; // pay at most 1.8x own fair value
const FLOOR_RATE = 0.0004; // always fine to pay up to 4 bps

export async function runBuyer({ symbol = "HBAR/USD", side = "put", notional = 50, durationSec = 600, strikePct = 100, url = `http://localhost:${PORT}`, wallet, log = console.log }) {
  wallet ||= new ethers.Wallet(process.env.BUYER_KEY, provider);
  const say = (kind, msg, extra = {}) => log({ t: Date.now(), agent: "buyer", kind, msg, ...extra });
  const isPut = side !== "call";

  say("info", `Task: protect ${notional} against ${symbol} ${isPut ? "falling" : "rising"} over the next ${durationSec}s. Buying the underwriter's risk feed, then asking for a quote.`);
  // Pay-per-call market data over x402 (HBAR on Hedera). Informational: the buyer still runs its own model.
  if (IS_HEDERA && !process.env.SKIP_X402)
    await buyRiskFeed({ url, symbol, key: wallet.privateKey, log }).catch((e) => (say("info", `x402 risk feed unavailable (${e.message}); continuing without it.`), null));
  const body = JSON.stringify({ buyer: wallet.address, symbol, side, notional, durationSec, strikePct });
  const res = await fetch(`${url}/quote`, { method: "POST", headers: { "content-type": "application/json" }, body });
  const offer = await res.json();
  if (res.status !== 402) {
    say("reject", `No offer (HTTP ${res.status}): ${offer.reason || offer.error}`);
    return { bought: false, reason: offer.reason || offer.error };
  }
  const acc = offer.accepts[0];
  const q = acc.quote;
  const vault = new ethers.Contract(acc.payTo, vaultArtifact().abi, wallet);

  // 1. Is the quote really signed by the vault's underwriter key?
  const tuple = { ...q, notional: BigInt(q.notional), premium: BigInt(q.premium), maxPayout: BigInt(q.maxPayout), strike: BigInt(q.strike), duration: BigInt(q.duration), validUntil: BigInt(q.validUntil), nonce: BigInt(q.nonce) };
  const signer = ethers.verifyMessage(ethers.getBytes(quoteDigest(acc.payTo, tuple)), acc.signature);
  const [onchainUnderwriter, free] = await Promise.all([vault.underwriter(), vault.freeCollateral()]);
  if (signer.toLowerCase() !== onchainUnderwriter.toLowerCase()) {
    say("reject", `Quote signer ${signer} is not the vault's underwriter. Walking away.`);
    return { bought: false, reason: "bad signer" };
  }
  // 2. Can the vault actually pay? Counterparty check on-chain, not on trust.
  if (free < tuple.maxPayout) {
    say("reject", `Vault has ${fromUnits(free).toFixed(2)} free collateral, less than the ${fromUnits(tuple.maxPayout)} max payout. Walking away.`);
    return { bought: false, reason: "undercollateralised" };
  }
  // 3. Is the price fair by my own numbers?
  const m = await snapshot(symbol);
  const strike = Number(tuple.strike) / 10 ** FEEDS[symbol].decimals;
  const fv = fairValue({ live: m.live, oracle: m.oracle.price, strike, isPut, seconds: durationSec, sigma: m.sigma, deviation: m.deviation });
  const premium = fromUnits(tuple.premium);
  const rate = premium / notional;
  const limit = Math.max(fv.fair * TOLERANCE, FLOOR_RATE);
  const strikeDrift = Math.abs(strike / (m.live * strikePct / 100) - 1);
  if (strikeDrift > 0.002) {
    say("reject", `Quoted strike ${strike.toPrecision(6)} is ${bps(strikeDrift)} away from what I asked for. Walking away.`);
    return { bought: false, reason: "strike drift" };
  }
  if (rate > limit) {
    say("reject", `Offer is ${bps(rate)}; my own fair value is ${bps(fv.fair)} (vol ${pct(m.sigma)}), limit ${bps(limit)}. Too expensive, walking away.`);
    return { bought: false, reason: "overpriced", rate, fair: fv.fair };
  }
  // The offer is inside my hard limit. Whether it is worth taking for this task is a judgement call.
  let verdict = null;
  if (llmEnabled()) {
    verdict = await buyerJudgement({
      task: { market: symbol, protectAgainst: isPut ? "price falling" : "price rising", notional, durationSeconds: durationSec },
      offer: { premium, rateBps: rate * 1e4, strike, maxPayout: fromUnits(tuple.maxPayout), underwriterReasoning: acc.rationale },
      myView: { live: m.live, onChainOracle: m.oracle.price, basisBps: fv.dev * 1e4, vol: m.sigma, regime: m.regime, fairBps: fv.fair * 1e4, hardLimitBps: limit * 1e4, probabilityOracleUpdatesBeforeExpiry: fv.pUpdate },
    }).catch((e) => (say("info", `LLM judgement unavailable (${e.message}); deciding on rules.`), null));
    if (verdict?.decision === "reject") {
      say("reject", `Offer ${premium.toFixed(4)} (${bps(rate)}) is inside my limit, but I am passing. ${verdict.reasoning}`);
      return { bought: false, reason: "judgement", rate, fair: fv.fair };
    }
  }
  say("accept", `Offer ${premium.toFixed(4)} (${bps(rate)}) vs my fair value ${bps(fv.fair)}, limit ${bps(limit)}. Signer and vault collateral verified on-chain. Paying.${verdict?.reasoning ? " " + verdict.reasoning : ""}`);

  // 4. Pay the premium on-chain; this opens the policy.
  const tx = await vault.buyCover(tuple, acc.signature, await gasFor(vault.buyCover, [tuple, acc.signature], { value: toValue(tuple.premium) }));
  const rc = await tx.wait();
  const ev = rc.logs.map((l) => { try { return vault.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === "CoverBought");
  const id = Number(ev.args.id);
  say("buy", `Paid ${premium.toFixed(4)} premium. Policy #${id} is open: ${side} ${notional} ${symbol} @ ${strike.toPrecision(6)}.`, { tx: tx.hash });

  // 5. Present the payment proof to the underwriter and collect the receipt.
  const receipt = await fetch(`${url}/policy/${id}`, { headers: { "x-payment": tx.hash } }).then((r) => r.json()).catch(() => null);
  return { bought: true, id, tx: tx.hash, premium, strike, receipt };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [symbol, side, notional, durationSec, strikePct] = process.argv.slice(2);
  runBuyer({ symbol: symbol || "HBAR/USD", side: side || "put", notional: Number(notional || 50), durationSec: Number(durationSec || 600), strikePct: Number(strikePct || 100), log: (e) => console.log(`[${e.agent}] ${e.kind}: ${e.msg}${e.tx ? " tx " + e.tx : ""}`) })
    .then((r) => { console.log(r); process.exit(0); })
    .catch((e) => { console.error(e); process.exit(1); });
}
