// Underwriter agent: decides whether to sell a cover and at what price, then signs the quote.
import { ethers } from "ethers";
import { FEEDS, toUnits, quoteDigest, DECIMALS } from "./config.mjs";
import { snapshot } from "./market.mjs";
import { fairValue, bps, pct } from "./pricing.mjs";
import { llmEnabled, underwriterJudgement } from "./brain.mjs";

export const POLICY = {
  minDuration: Number(process.env.MIN_DURATION || 60),
  maxDuration: 6 * 3600,
  maxNotional: 500, // native token
  capPct: 0.1, // max payout as a share of notional
  maxPayoutShareOfFree: 0.25, // one policy may lock at most 25% of free collateral
  maxNetExposure: 600, // |puts - calls| notional the vault will carry per market
  margin: 0.15,
  minRate: 0.0002, // 2 bps floor
  maxSnipeFraction: 0.004, // decline if the cover is already this deep in the money against the oracle
  quoteTtl: 90,
};

/**
 * @param req  { buyer, symbol, side: "put"|"call", notional, durationSec, strikePct? }
 * @param book { free, collateral, locked, exposure: { [symbol]: netPutNotional } }  (native token, floats)
 * @returns { ok:true, quote, sig, terms, rationale } | { ok:false, reason, rationale }
 */
export async function underwrite(req, book, signer, vaultAddress) {
  const f = FEEDS[req.symbol];
  const isPut = req.side !== "call";
  const notional = Number(req.notional);
  const duration = Math.round(Number(req.durationSec));
  const decline = (reason, extra = {}) => ({ ok: false, reason, rationale: `DECLINE ${req.side} ${notional} on ${req.symbol}: ${reason}`, ...extra });

  if (!f) return decline(`market ${req.symbol} is not supported`);
  if (!ethers.isAddress(req.buyer)) return decline("buyer address missing");
  if (!(notional > 0) || notional > POLICY.maxNotional) return decline(`notional must be in (0, ${POLICY.maxNotional}]`);
  if (!(duration >= POLICY.minDuration && duration <= POLICY.maxDuration)) return decline(`duration must be ${POLICY.minDuration}-${POLICY.maxDuration}s`);

  const m = await snapshot(req.symbol);
  const strike = m.live * (Number(req.strikePct || 100) / 100);
  const fv = fairValue({ live: m.live, oracle: m.oracle.price, strike, isPut, seconds: duration, sigma: m.sigma, deviation: m.deviation });

  // Guardrail 1: collateral. Never lock more than a fixed share of free collateral in one policy.
  const maxPayout = notional * POLICY.capPct;
  if (maxPayout > book.free * POLICY.maxPayoutShareOfFree)
    return decline(`max payout ${maxPayout.toFixed(2)} exceeds ${pct(POLICY.maxPayoutShareOfFree)} of free collateral (${book.free.toFixed(2)})`, { market: m });

  // Guardrail 2: oracle-lag sniping. The on-chain feed lags the live price; a buyer can ask for cover that
  // is already in the money against the stale answer. Price it in, or walk away if it is blatant.
  if (fv.stale > POLICY.maxSnipeFraction)
    return decline(
      `oracle-lag snipe: on-chain feed is ${bps(Math.abs(fv.dev))} away from live and this cover is already ${bps(fv.stale)} in the money against it`,
      { market: m, fv }
    );

  // Guardrail 3: directional exposure. Skew the price against the crowded side, refuse past the limit.
  const net = book.exposure?.[req.symbol] || 0;
  const netAfter = net + (isPut ? notional : -notional);
  if (Math.abs(netAfter) > POLICY.maxNetExposure && Math.abs(netAfter) > Math.abs(net))
    return decline(`net ${req.symbol} exposure would reach ${netAfter.toFixed(0)} (limit ${POLICY.maxNetExposure})`, { market: m, fv });
  const skew = Math.abs(netAfter) > Math.abs(net) ? 0.3 * (Math.abs(netAfter) / POLICY.maxNetExposure) : -0.1;

  const utilisation = book.collateral > 0 ? (book.locked + maxPayout) / book.collateral : 1;
  const utilLoad = 0.5 * utilisation ** 2;
  const stressLoad = m.regime === "stress" ? 0.5 : 0;
  let loading = 1 + POLICY.margin + skew + utilLoad + stressLoad;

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
