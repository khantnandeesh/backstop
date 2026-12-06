// Agent-reported oracle: pushes the live Coinbase BTC/USD spot price to the ReportedFeed contract.
// There is no Chainlink or other price oracle on Tachi, so this feed is operator-reported: the key
// that deployed the feed (the underwriter agent's key in this demo) is the only reporter.
//
//   node oracle.mjs            push if the feed is 0.5% or more away from live (Chainlink-style deviation)
//   node oracle.mjs --force    push now
//   node oracle.mjs --loop 30  keep checking every 30 seconds
import { MARKET, loadAgents, loadState, callContract, liveSpot, feedAnswer, sleep } from "./config.mjs";

export async function pushPrice({ force = false, price } = {}) {
  const { feed } = loadState();
  if (!feed) throw new Error("no feed deployed: run `node deploy.mjs` first");
  const { underwriter } = loadAgents();
  const [live, onchain] = await Promise.all([price ?? liveSpot(), feedAnswer(feed)]);
  const dev = live / onchain.price - 1;
  if (!force && Math.abs(dev) < MARKET.deviation) {
    console.log(`[oracle] feed ${onchain.price.toFixed(2)} is ${(dev * 1e4).toFixed(1)} bps from live ${live.toFixed(2)}: inside the ${MARKET.deviation * 100}% band, no update`);
    return null;
  }
  const answer = BigInt(Math.round(live * 10 ** MARKET.decimals));
  const tx = await callContract(underwriter, "ReportedFeed", feed, "set", [answer], "oracle report");
  console.log(`[oracle] reported ${MARKET.symbol} ${live.toFixed(2)} (was ${onchain.price.toFixed(2)})`);
  return { hash: tx.hash, price: live };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const loop = args.includes("--loop") ? Number(args[args.indexOf("--loop") + 1] || 30) : 0;
  do {
    await pushPrice({ force: args.includes("--force") }).catch((e) => console.error("[oracle]", e.message));
    if (loop) await sleep(loop * 1000);
  } while (loop);
}
