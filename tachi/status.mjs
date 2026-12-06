// Prints what is deployed and every recorded transaction as Markdown (from deployments.json).
import { loadState, loadAgents, spendable, txLink, addrLink, L1_EXPLORER, sats } from "./config.mjs";
const d = loadState();
const { underwriter, buyer } = loadAgents();
const [u, b] = await Promise.all([spendable(underwriter.pubKey), spendable(buyer.pubKey)]);
console.log(`| | |\n| --- | --- |`);
console.log(`| Underwriter agent | \`${underwriter.address}\` (Tachi account \`${underwriter.pubKey}\`), ${sats(u.total)} for gas |`);
console.log(`| Buyer agent | \`${buyer.address}\` (Tachi account \`${buyer.pubKey}\`), ${sats(b.total)} for gas |`);
for (const [k, label] of [["vault", "BackstopVaultBTC"], ["feed", "ReportedFeed (BTC/USD, operator-reported)"], ["token", "TestSats (bBTC, test settlement token)"]]) console.log(`| ${label} | ${d[k] ? `[\`${d[k]}\`](${addrLink(d[k])})` : "not deployed"} |`);
const f = d.funding || {};
if (f.l1Txid) console.log(`| L1 funding (signet) | [\`${f.l1Txid}\`](${L1_EXPLORER}/tx/${f.l1Txid}), ${sats(f.l1AmountSats)} into vault \`${f.vaultAddress}\` |`);
if (f.depositTxHash) console.log(`| Tachi deposit | [\`${f.depositTxHash}\`](${txLink(f.depositTxHash)}) |`);
for (const [k, h] of Object.entries(d.txs || {})) console.log(`| ${k} | [\`${h}\`](${txLink(h)}) |`);
for (const fl of d.flows || []) {
  console.log(`\nPolicy #${fl.policy} (${fl.at}): ${fl.side} ${fl.notional} sats, ${fl.durationSec}s, premium ${fl.premium} sats, strike ${fl.strike}, settled at ${fl.settlePrice}, payout ${fl.payout} sats\n`);
  for (const [k, h] of Object.entries(fl.txs)) if (h) console.log(`- ${k}: [\`${h}\`](${txLink(h)})`);
}
