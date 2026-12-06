// Underwriter agent: decides whether to sell a cover and at what price, then signs the quote.
import { ethers } from "ethers";
import { FEEDS, toUnits, quoteDigest, DECIMALS } from "./config.mjs";
import { snapshot } from "./market.mjs";
import { POLICY, assess, bps, pct } from "./pricing.mjs";
import { llmEnabled, underwriterJudgement } from "./brain.mjs";

/**
 * @param req  { buyer, symbol, side: "put"|"call", notional, durationSec, strikePct? }
 * @param book { free, collateral, locked, exposure: { [symbol]: netPutNotional } }  (native token, floats)
 * @returns { ok:true, quote, sig, terms, rationale } | { ok:false, reason, rationale }
 */
export async function underwrite(req, book, signer, vaultAddress) {
  const f = FEEDS[req.symbol];
  const decline = (reason, extra = {}) => ({ ok: false, reason, rationale: `DECLINE ${req.side} ${Number(req.notional)} on ${req.symbol}: ${reason}`, ...extra });

  if (!f) return decline(`market ${req.symbol} is not supported`);
  if (!ethers.isAddress(req.buyer)) return decline("buyer address missing");

  // Layers 1 and 2: the guardrails and the oracle-aware price, on this agent's own view of the market.
  const m = await snapshot(req.symbol);
  const a = assess(req, m, book);
  if (!a.ok) return decline(a.reason, { market: m, fv: a.fv });
  const { isPut, notional, duration, strike, fv, maxPayout, skew, utilLoad, stressLoad } = a;
  let { loading } = a;

  // Judgement layer: an LLM risk officer reviews the model's proposal together with the desk's
  // recent results. It can decline or move the loading inside fixed bounds; it cannot lift a guardrail.
  let officer = null;
  if (llmEnabled()) {
    try {
      officer = await underwriterJudgement({
        request: { market: req.symbol, side: req.side, notional, durationSeconds: duration, strike, strikePctOfLive: Number(req.strikePct || 100) },
        market: { live: m.live, onChainOracle: m.oracle.price, basisBps: fv.dev * 1e4, oracleAgeSeconds: Math.round(Date.now() / 1000 - m.oracle.updatedAt), volShort: m.volShort, volLong: m.volLong, regime: m.regime },
        model: { fairBps: fv.fair * 1e4, probabilityOracleUpdatesBeforeExpiry: fv.pUpdate, payoffIfOracleStaysStaleBps: fv.stale * 1e4, proposedLoading: loading, proposedPremium: notional * Math.max(fv.fair * loading, POLICY.minRate), maxPayout },
        book: { collateral: book.collateral, free: book.free, locked: book.locked, netPutExposureBySymbol: book.exposure || {}, premiumsEarned: book.premiumsEarned, claimsPaid: book.claimsPaid },
        recentSettledPolicies: book.history || [],
      });
    } catch (e) {
      officer = { error: e.message };
    }
    if (officer?.decision === "decline") return decline(`risk officer: ${officer.reasoning}`, { market: m, fv });
    if (officer?.loading_adjustment) loading += officer.loading_adjustment;
  }
  const rate = Math.max(fv.fair * loading, POLICY.minRate);
  const premium = notional * rate;

  const rationale =
    `QUOTE ${req.side} ${notional} on ${req.symbol}, ${duration}s, strike ${strike.toPrecision(6)}: ` +
    `live ${m.live.toPrecision(6)} vs on-chain oracle ${m.oracle.price.toPrecision(6)} (basis ${bps(fv.dev)}); ` +
    `vol ${pct(m.sigma)} (${m.regime}); P(oracle updates before expiry) ${pct(fv.pUpdate)}; ` +
    `fair ${bps(fv.fair)}; loading x${loading.toFixed(2)} (margin ${pct(POLICY.margin)}, skew ${pct(skew)}, utilisation ${pct(utilLoad)}, stress ${pct(stressLoad)}` +
    (officer?.reasoning ? `, risk officer ${officer.loading_adjustment >= 0 ? "+" : ""}${pct(officer.loading_adjustment)}` : "") +
    `); premium ${premium.toFixed(4)} (${bps(rate)}), max payout ${maxPayout.toFixed(2)}.` +
    (officer?.reasoning ? ` Risk officer: ${officer.reasoning}` : officer?.error ? ` (Risk officer unavailable, rules only: ${officer.error})` : "");

  const quote = {
    buyer: req.buyer,
    feed: f.feed,
    isPut,
    notional: toUnits(notional),
    premium: toUnits(premium),
    maxPayout: toUnits(maxPayout),
    strike: BigInt(Math.round(strike * 10 ** f.decimals)),
    duration: BigInt(duration),
    validUntil: BigInt(Math.floor(Date.now() / 1000) + POLICY.quoteTtl),
    nonce: BigInt(ethers.hexlify(ethers.randomBytes(8))),
    rationale: ethers.id(rationale),
  };
  const sig = await signer.signMessage(ethers.getBytes(quoteDigest(vaultAddress, quote)));
  return { ok: true, quote, sig, rationale, market: m, fv, terms: { symbol: req.symbol, side: isPut ? "put" : "call", notional, premium, maxPayout, strike, duration, rate, decimals: DECIMALS } };
}
