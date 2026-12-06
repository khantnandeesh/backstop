// Market data: live price + candles from Coinbase (off-chain), oracle answer from the on-chain feed.
import { ethers } from "ethers";
import { provider, FEEDS, FEED_ABI } from "./config.mjs";
import { realisedVol } from "./pricing.mjs";

const UA = { "User-Agent": "backstop-agent" };
async function getJson(url) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}
export async function liveSpot(product) {
  if (process.env.MOCK_SPOT) return Number(process.env.MOCK_SPOT);
  return Number((await getJson(`https://api.coinbase.com/v2/prices/${product}/spot`)).data.amount);
}
export async function minuteCloses(product, n = 300) {
  const c = await getJson(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=60`);
  return c.slice(0, n).reverse().map((k) => ({ t: k[0], p: k[4] }));
}
export async function oracleAnswer(symbol) {
  const f = FEEDS[symbol];
  const c = new ethers.Contract(f.feed, FEED_ABI, provider);
  const [, answer, , updatedAt] = await c.latestRoundData();
  return { price: Number(answer) / 10 ** f.decimals, raw: answer, updatedAt: Number(updatedAt) };
}

/** One independent view of a market. Each agent builds its own. */
export async function snapshot(symbol) {
  const f = FEEDS[symbol];
  if (!f) throw new Error("unknown market " + symbol);
  const [live, closes, oracle] = await Promise.all([liveSpot(f.product), minuteCloses(f.product).catch(() => []), oracleAnswer(symbol)]);
  const ps = closes.map((c) => c.p);
  const volLong = realisedVol(ps, 60) ?? 0.8;
  const volShort = realisedVol(ps.slice(-30), 60) ?? volLong;
  const regime = volShort > 1.8 * volLong ? "stress" : "calm";
  return { symbol, live, oracle, volShort, volLong, sigma: Math.max(volShort, volLong, 0.2), regime, deviation: f.deviation, history: closes, at: Date.now() };
}
