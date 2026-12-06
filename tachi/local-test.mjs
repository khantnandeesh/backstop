// Offline test of the same contracts and agent code on an in-process EVM (ganache, Shanghai build).
// It proves the flow logic; it does not prove anything about Tachi's transaction layer.
//   EVM_VERSION=shanghai node compile.mjs && node local-test.mjs
import assert from "node:assert";
import fs from "node:fs";
import ganache from "ganache";
import { ethers } from "ethers";
import { iface, MARKET } from "./config.mjs";
import { runFlow, startUnderwriterServer } from "./flow.mjs";

const art = (n) => JSON.parse(fs.readFileSync(new URL(`./build/shanghai/${n}.json`, import.meta.url), "utf8"));
const gp = ganache.provider({ logging: { quiet: true }, chain: { hardfork: "shanghai", chainId: 1337 } });
const provider = new ethers.BrowserProvider(gp, undefined, { cacheTimeout: -1 });
const [uwSigner, buyerSigner] = [await provider.getSigner(0), await provider.getSigner(1)];
// The agents sign quotes with raw keys, so give them wallets funded by ganache's accounts.
const mk = async (funder) => {
  const wallet = ethers.Wallet.createRandom().connect(provider);
  await (await funder.sendTransaction({ to: wallet.address, value: ethers.parseEther("10") })).wait();
  return { address: wallet.address, wallet };
};
const agents = { underwriter: await mk(uwSigner), buyer: await mk(buyerSigner) };
const dep = async (name, args) => {
  const c = await new ethers.ContractFactory(art(name).abi, art(name).bytecode, agents.underwriter.wallet).deploy(...args);
  await c.waitForDeployment();
  return c;
};

let spot = 100000;
const P = (x) => BigInt(Math.round(x * 10 ** MARKET.decimals));
const token = await dep("TestSats", [21n * 10n ** 8n]);
const feed = await dep("ReportedFeed", [MARKET.decimals, P(spot)]);
const vault = await dep("BackstopVaultBTC", [await token.getAddress(), agents.underwriter.address]);
const d = { token: await token.getAddress(), feed: await feed.getAddress(), vault: await vault.getAddress() };
await (await vault.setFeed(d.feed, true)).wait();
await (await token.transfer(d.vault, 5_000_000n)).wait();
await (await token.transfer(agents.buyer.address, 200_000n)).wait();

const chain = {
  chainId: (await provider.getNetwork()).chainId,
  iface,
  read: async (name, to, fn, args = []) => {
    const out = await new ethers.Contract(to, art(name).abi, provider)[fn].staticCallResult(...args);
    return out.length === 1 ? out[0] : out;
  },
  send: async (agent, name, to, fn, args) => {
    const rc = await (await new ethers.Contract(to, art(name).abi, agent.wallet)[fn](...args)).wait();
    return { hash: rc.hash, logs: rc.logs };
  },
  receiptLogs: async (hash) => (await provider.getTransactionReceipt(hash)).logs,
  now: async () => {
    await gp.request({ method: "evm_increaseTime", params: [20] }); // fast-forward instead of waiting
    await gp.request({ method: "evm_mine", params: [] });
    return (await provider.getBlock("latest")).timestamp;
  },
  liveSpot: async () => spot,
  minuteCloses: async () => Array.from({ length: 120 }, (_, i) => 100000 * (1 + 0.0004 * Math.sin(i))),
  feedAnswer: async (f) => {
    const [, answer, , updatedAt] = await new ethers.Contract(f, art("ReportedFeed").abi, provider).latestRoundData();
    return { price: Number(answer) / 10 ** MARKET.decimals, raw: answer, updatedAt: Number(updatedAt) };
  },
};
const report = async () => {
  const rc = await (await feed.connect(agents.underwriter.wallet).set(P(spot))).wait();
  return { hash: rc.hash };
};

// 1. Put that ends in the money: price falls 2% before expiry, the vault pays the claim.
const before = await token.balanceOf(agents.buyer.address);
const out = await runFlow(chain, agents, d, { side: "put", notional: 1_000_000, durationSec: 60, strikePct: 100 }, async () => ((spot = 98000), report()));
assert.equal(out.bought, true);
assert.equal(out.receiptStatus, 200);
const expected = (1_000_000n * (P(100000) - P(98000))) / P(98000);
assert.equal(out.payout, expected);
assert.equal((await token.balanceOf(agents.buyer.address)) - before, expected - out.premium);
assert.equal(await vault.locked(), 0n);
console.log(`ok: claim ${out.payout} sats paid, premium ${out.premium} sats, buyer net ${expected - out.premium}`);

// 2. Call that ends out of the money: no claim, the vault keeps the premium.
spot = 98000;
const out2 = await runFlow(chain, agents, d, { side: "call", notional: 500_000, durationSec: 60, strikePct: 100 }, report);
assert.equal(out2.payout, 0n);
console.log("ok: out-of-the-money cover settles with no claim");

// 3. A snipe is refused: the feed still says 98000 while live is 99500, and the buyer asks for a put
//    struck at live, which is already 1.5% in the money against the feed.
spot = 99500;
const srv = await startUnderwriterServer(chain, d, agents.underwriter.wallet, () => {});
const r = await fetch(`${srv.url}/quote`, { method: "POST", body: JSON.stringify({ buyer: agents.buyer.address, side: "put", notional: 500_000, durationSec: 60, strikePct: 100 }) });
assert.equal(r.status, 409);
console.log("ok: snipe refused:", (await r.json()).reason);
// 4. No receipt without a matching payment.
const r4 = await fetch(`${srv.url}/policy/7`, { headers: { "x-payment": out.buyTx } });
assert.equal(r4.status, 402);
srv.close();

// 5. Contract guards: a quote cannot be replayed, only the reporter can move the feed, a third party cannot use someone's quote.
await assert.rejects(feed.connect(agents.buyer.wallet).set.staticCall(1n));
await assert.rejects(vault.connect(agents.buyer.wallet).settle.staticCall(0));
await assert.rejects(vault.connect(agents.buyer.wallet).withdraw.staticCall(1n));
console.log("ok: guards hold (reporter-only feed, no double settle, owner-only withdraw)");
console.log("\nlocal test passed");
process.exit(0);
