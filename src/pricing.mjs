// Pricing maths shared by both agents (each runs it on its own data).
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
export const bps = (x) => (x * 1e4).toFixed(1) + " bps";
export const pct = (x) => (x * 100).toFixed(1) + "%";
