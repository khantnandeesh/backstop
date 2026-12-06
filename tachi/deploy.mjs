// Deploys the Tachi contracts with the underwriter agent's key and seeds the market. Safe to re-run:
// finished steps are recorded in deployments.json and skipped.
//   1. TestSats      settlement token (test only, 1 unit = 1 sat)
//   2. ReportedFeed  BTC/USD feed, operator-reported, seeded with the live Coinbase price
//   3. BackstopVaultBTC, allow the feed, fund collateral, give the buyer agent working capital
import { ethers } from "ethers";
import { MARKET, loadAgents, loadState, saveState, deployContract, callContract, read, spendable, liveSpot, sats, addrLink } from "./config.mjs";

const SUPPLY = 21n * 10n ** 8n; // 21 bBTC
const COLLATERAL = BigInt(process.env.SEED_COLLATERAL || 5_000_000); // sats of test token in the vault
const BUYER_FUNDS = BigInt(process.env.SEED_BUYER || 200_000);

const { underwriter, buyer } = loadAgents();
let d = loadState();
const gasFunds = (await spendable(underwriter.pubKey)).total;
console.log(`deployer ${underwriter.address} holds ${sats(gasFunds)} for gas`);
if (!d.vault && gasFunds < 1100n) {
  console.log("not enough sats on Tachi to deploy (the vault deploy alone reserves 1,000). Run `node fund.mjs` first.");
  process.exit(2);
}

if (!d.token) {
  const r = await deployContract(underwriter, "TestSats", [SUPPLY]);
  d = saveState({ network: "tachi-signet-1", evmChainId: Number(0x54434849), underwriter: underwriter.address, buyer: buyer.address, token: r.address, txs: { ...(d.txs || {}), deployToken: r.hash } });
}
if (!d.feed) {
  const price = await liveSpot();
  const r = await deployContract(underwriter, "ReportedFeed", [MARKET.decimals, BigInt(Math.round(price * 10 ** MARKET.decimals))]);
  d = saveState({ feed: r.address, txs: { ...d.txs, deployFeed: r.hash } });
}
if (!d.vault) {
  const r = await deployContract(underwriter, "BackstopVaultBTC", [d.token, underwriter.address]);
  d = saveState({ vault: r.address, txs: { ...d.txs, deployVault: r.hash } });
}
if (!d.txs.setFeed) {
  const r = await callContract(underwriter, "BackstopVaultBTC", d.vault, "setFeed", [d.feed, true]);
  d = saveState({ txs: { ...d.txs, setFeed: r.hash } });
}
if (!d.txs.collateral) {
  const r = await callContract(underwriter, "TestSats", d.token, "transfer", [d.vault, COLLATERAL], "fund collateral");
  d = saveState({ txs: { ...d.txs, collateral: r.hash } });
}
if (!d.txs.buyerFunds) {
  const r = await callContract(underwriter, "TestSats", d.token, "transfer", [buyer.address, BUYER_FUNDS], "fund buyer");
  d = saveState({ txs: { ...d.txs, buyerFunds: r.hash } });
}

const [uw, bal, allowed] = await Promise.all([read("BackstopVaultBTC", d.vault, "underwriter"), read("TestSats", d.token, "balanceOf", [d.vault]), read("BackstopVaultBTC", d.vault, "feedAllowed", [d.feed])]);
console.log(`\ntoken  ${d.token}  ${addrLink(d.token)}\nfeed   ${d.feed}  ${addrLink(d.feed)}\nvault  ${d.vault}  ${addrLink(d.vault)}`);
console.log(`checks: vault.underwriter ${uw} ${ethers.getAddress(uw) === underwriter.address ? "ok" : "MISMATCH"}; collateral ${sats(bal)}; feed allowed ${allowed}`);
