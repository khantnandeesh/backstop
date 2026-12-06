// Pricing maths shared by both agents (each runs it on its own data), and the underwriter's rule book.
export function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp((-x * x) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}
const YEAR = 365 * 24 * 3600;

/** Black-Scholes value (zero rates) in quote currency per unit of underlying. */
export function blackScholes({ spot, strike, sigma, seconds, isPut }) {
  const s = Math.max(sigma, 1e-6) * Math.sqrt(seconds / YEAR);
  const d1 = Math.log(spot / strike) / s + s / 2;
  const d2 = d1 - s;
  return isPut ? strike * normCdf(-d2) - spot * normCdf(-d1) : spot * normCdf(d1) - strike * normCdf(d2);
}

/** Payout as a fraction of notional if the oracle prints `price` at expiry (mirrors BackstopVault.payoutAt). */
export function payoffFraction({ isPut, strike, price }) {
  if (isPut) return price >= strike ? 0 : (strike - price) / price;
  return price <= strike ? 0 : (price - strike) / strike;
}

/**
 * Oracle-aware fair value of a cover, as a fraction of notional.
 * The policy settles on the on-chain feed, which only moves when the live price
 * deviates from its last answer by `deviation`. So the payoff is a mixture:
 *  - feed does not update before expiry -> payoff is already known (stale answer)
 *  - feed updates                       -> payoff follows the live price
 */
export function fairValue({ live, oracle, strike, isPut, seconds, sigma, deviation }) {
  const s = Math.max(sigma, 1e-6) * Math.sqrt(seconds / YEAR);
  const dev = live / oracle - 1;
  let pUpdate = 1;
  if (Math.abs(dev) < deviation) {
    const up = Math.log((1 + deviation) / (1 + dev));
    const down = Math.log((1 + dev) / (1 - deviation));
    pUpdate = Math.min(1, 2 * (1 - normCdf(up / s)) + 2 * (1 - normCdf(down / s)));
  }
  const stale = payoffFraction({ isPut, strike, price: oracle });
  const moving = blackScholes({ spot: live, strike, sigma, seconds, isPut }) / (isPut ? live : strike);
  const intrinsicLive = payoffFraction({ isPut, strike, price: live });
  const fair = (1 - pUpdate) * stale + pUpdate * Math.max(moving, intrinsicLive);
  return { fair, pUpdate, stale, moving, dev, intrinsicLive };
}

/** Annualised realised vol from a series of prices sampled every `stepSeconds`. */
export function realisedVol(prices, stepSeconds) {
  if (prices.length < 3) return null;
  const r = [];
  for (let i = 1; i < prices.length; i++) r.push(Math.log(prices[i] / prices[i - 1]));
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const v = r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v * (YEAR / stepSeconds));
}
const env = globalThis.process?.env ?? {};

/** The underwriter's limits. They are fixed in code: the judgement layer cannot move them. */
export const POLICY = {
  minDuration: Number(env.MIN_DURATION || 60),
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
 * Guardrails and the model's price for one request: everything the underwriter decides before the
 * judgement layer and the signature. It has no I/O, so the public dashboard runs the same code on live data.
 * @param req  { symbol, side: "put"|"call", notional, durationSec, strikePct? }
 * @param m    market snapshot { live, oracle: { price }, sigma, regime, deviation }
 * @param book { free, collateral, locked, exposure: { [symbol]: netPutNotional } }  (native token, floats)
 * @returns { ok:false, reason, fv? } | { ok:true, isPut, notional, duration, strike, fv, maxPayout, skew, utilLoad, stressLoad, loading }
 */
export function assess(req, m, book) {
  const isPut = req.side !== "call";
  const notional = Number(req.notional);
  const duration = Math.round(Number(req.durationSec));
  if (!(notional > 0) || notional > POLICY.maxNotional) return { ok: false, reason: `notional must be in (0, ${POLICY.maxNotional}]` };
  if (!(duration >= POLICY.minDuration && duration <= POLICY.maxDuration)) return { ok: false, reason: `duration must be ${POLICY.minDuration}-${POLICY.maxDuration}s` };

  const strike = m.live * (Number(req.strikePct || 100) / 100);
  const fv = fairValue({ live: m.live, oracle: m.oracle.price, strike, isPut, seconds: duration, sigma: m.sigma, deviation: m.deviation });

  // Guardrail 1: collateral. Never lock more than a fixed share of free collateral in one policy.
  const maxPayout = notional * POLICY.capPct;
  if (maxPayout > book.free * POLICY.maxPayoutShareOfFree)
    return { ok: false, reason: `max payout ${maxPayout.toFixed(2)} exceeds ${pct(POLICY.maxPayoutShareOfFree)} of free collateral (${book.free.toFixed(2)})` };

  // Guardrail 2: oracle-lag sniping. The on-chain feed lags the live price; a buyer can ask for cover that
  // is already in the money against the stale answer. Price it in, or walk away if it is blatant.
  if (fv.stale > POLICY.maxSnipeFraction)
    return { ok: false, fv, reason: `oracle-lag snipe: on-chain feed is ${bps(Math.abs(fv.dev))} away from live and this cover is already ${bps(fv.stale)} in the money against it` };

  // Guardrail 3: directional exposure. Skew the price against the crowded side, refuse past the limit.
  const net = book.exposure?.[req.symbol] || 0;
  const netAfter = net + (isPut ? notional : -notional);
  if (Math.abs(netAfter) > POLICY.maxNetExposure && Math.abs(netAfter) > Math.abs(net))
    return { ok: false, fv, reason: `net ${req.symbol} exposure would reach ${netAfter.toFixed(0)} (limit ${POLICY.maxNetExposure})` };
  const skew = Math.abs(netAfter) > Math.abs(net) ? 0.3 * (Math.abs(netAfter) / POLICY.maxNetExposure) : -0.1;

  const utilisation = book.collateral > 0 ? (book.locked + maxPayout) / book.collateral : 1;
  const utilLoad = 0.5 * utilisation ** 2;
  const stressLoad = m.regime === "stress" ? 0.5 : 0;
  const loading = 1 + POLICY.margin + skew + utilLoad + stressLoad;
  return { ok: true, isPut, notional, duration, strike, fv, maxPayout, skew, utilLoad, stressLoad, loading };
}

export const bps = (x) => (x * 1e4).toFixed(1) + " bps";
export const pct = (x) => (x * 100).toFixed(1) + "%";
