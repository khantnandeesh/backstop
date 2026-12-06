// Records the picture for the demo video: one continuous, real-time take of the live dashboard.
// Nothing is sped up and no waits are cut. The captions pace each scene; the submitted video covers
// them and carries a separately recorded voice-over (see README.md).
//
//   WEB_URL=http://localhost:4020 node video/demo.mjs
//
// Needs a running server (npm start) with funded agents, Playwright and FFmpeg.
// Writes clip.mp4, captions.srt and script.txt to video/clips/backstop-demo/.
// It spends real testnet HBAR: two premiums, three x402 payments and gas.
import fs from "node:fs";
import { launch, close, Clip, WEB } from "./rec.mjs";

const SYMBOL = "HBAR/USD";
const COVER_SECONDS = 90; // long enough to film the purchase, short enough to see it settle
const WORDS_PER_SECOND = 2.5; // an unhurried reading pace

const state = async () => (await fetch(`${WEB}/api/state?symbol=${encodeURIComponent(SYMBOL)}`)).json();

await launch();
const c = await new Clip("backstop-demo").open(null);
const page = c.page;
const captions = [];

// Answer HashScan's cookie prompt before filming, so the last scene opens on the transaction.
await page.goto("https://hashscan.io/testnet/dashboard", { waitUntil: "domcontentloaded" }).catch(() => {});
await page.getByRole("button", { name: /reject/i }).click({ timeout: 15_000 }).catch(() => {});
await c.goto("/");

async function mountCaption() {
  await page.addStyleTag({
    content: `#cap{position:fixed;left:0;right:0;bottom:0;min-height:96px;z-index:2147483640;pointer-events:none;display:flex;
    align-items:center;justify-content:center;padding:12px 160px;box-sizing:border-box;background:rgba(9,10,12,.95);
    border-top:1px solid #26292e;color:#f4f4f5;font:500 30px/1.3 system-ui,-apple-system,"Segoe UI",sans-serif;text-align:center}
    #ttl{position:fixed;inset:0;z-index:2147483641;pointer-events:none;background:#0d0e10;color:#ececee;display:flex;flex-direction:column;
    align-items:center;justify-content:center;gap:20px;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;transition:opacity .6s ease-out}
    #ttl b{font-size:88px;font-weight:600;line-height:1}#ttl span{font-size:32px;color:#a3a6ad}#ttl small{font-size:20px;color:#70747c;margin-top:28px}`,
  });
  await page.evaluate(() => {
    const el = document.createElement("div");
    el.id = "cap";
    document.documentElement.appendChild(el);
  });
}

/** Show a caption and keep it on screen long enough to be read aloud. */
async function say(text, extraMs = 700) {
  await page.evaluate((t) => (document.getElementById("cap").textContent = t), text);
  const ms = (text.split(/\s+/).length / WORDS_PER_SECOND) * 1000 + extraMs;
  captions.push({ from: c.now(), to: c.now() + ms / 1000, text });
  console.log(`  ${c.now().toFixed(1).padStart(6)}s  ${text}`);
  await c.hold(ms);
}

/** Keep filming until the server's log shows a matching entry newer than `since`. */
async function event(since, match, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const hit = (await state()).log.find((e) => e.t > since && match(e));
    if (hit) return hit;
    await c.hold(400);
  }
  throw new Error("timed out waiting for an agent event");
}

async function idle() {
  while ((await state()).busy) await c.hold(400);
}

async function setField(selector, value) {
  await c.click(selector);
  await page.keyboard.press("ControlOrMeta+A");
  await page.locator(selector).pressSequentially(String(value), { delay: 70 });
  await c.hold(300);
}

const preset = (label) => page.locator("#presets button", { hasText: label });
const underwriterAnswer = (e) => e.agent === "underwriter" && (e.kind === "quote" || e.kind === "decline");

await mountCaption();
await page.evaluate(() => {
  const el = document.createElement("div");
  el.id = "ttl";
  el.innerHTML = "<b>Backstop</b><span>Price cover that AI agents buy from each other</span><small>Hedera testnet · recorded in real time</small>";
  document.documentElement.appendChild(el);
});

await c.start();

// Title, then what this is.
await c.hold(3200);
await page.evaluate(() => (document.getElementById("ttl").style.opacity = "0"));
await c.hold(700);
await say("An AI agent holding HBAR for a few minutes has no way to hedge it. Backstop lets it buy price cover from another agent, on Hedera.");
await c.moveTo("#px-v");
await c.zoom("#px-v", 1.5);
await say("The underwriter agent watches two prices: the live market, and the Chainlink feed on-chain. The feed lags, and that gap is the risk.");
await c.zoom(null, 1);

// 1. A normal purchase.
// The "Hedge a fall" preset strikes at the live price. When the market has run ahead of the feed, that
// cover is already deep in the money against the stale answer and the underwriter refuses it as a
// snipe. So this request strikes about 15 bps above the feed's last answer: a little in the money, and
// quotable. The strike field moves in steps of 0.1%.
const { price: live, oracle } = (await state()).market;
const strikePct = Math.min(101, Math.max(99, Math.round(((oracle * 1.0015) / live) * 1000) / 10));
await setField("#f-duration", COVER_SECONDS);
await setField("#f-strike", strikePct);
let t0 = Date.now();
await say(`A buyer agent wants to protect 5 HBAR against a fall for the next ${COVER_SECONDS} seconds.`, 300);
await c.click("#run-btn");
await c.zoom("#feed", 1.45);
await event(t0, (e) => e.agent === "buyer" && e.kind === "x402");
await say("First it pays the underwriter 0.05 HBAR over x402 for its risk data. A real Hedera payment.");
if ((await event(t0, underwriterAnswer)).kind !== "quote") throw new Error("the first cover was declined: retake");
await say("The underwriter prices the cover for the oracle's lag. Then its AI risk officer reviews that price against the desk's recent results, and the quote is signed.");
await event(t0, (e) => e.agent === "buyer" && (e.kind === "accept" || e.kind === "buy"));
await say("The buyer verifies the signature and the vault's collateral on-chain, reasons about the price itself, then pays the premium.");
await event(t0, (e) => e.agent === "buyer" && e.kind === "buy");
await idle();
const first = (await state()).policies.reduce((a, b) => (b.id > a.id ? b : a));
const firstRow = () => page.locator("#pol-body tr.pol", { hasText: `#${first.id}` }).first();
await c.zoom(null, 1);
await c.moveTo(firstRow());
await c.zoom(firstRow(), 1.3);
await say("The policy is open in the vault contract, with collateral locked against it.");
await c.zoom(null, 1);

// 2. An attack on the stale oracle.
t0 = Date.now();
await c.moveTo(preset("Try an oracle-lag snipe"));
await say("Now an attack. The on-chain price is stale, so this buyer asks for cover that is already winning.", 300);
await c.click(preset("Try an oracle-lag snipe"));
await c.zoom("#feed", 1.45);
if ((await event(t0, underwriterAnswer)).kind !== "decline") throw new Error("the snipe was quoted, not refused: retake");
await say("The underwriter spots the oracle-lag snipe and refuses to quote.");
await idle();
await c.zoom(null, 1);

// 3. A second market.
await c.click(page.locator("#mkt-sel button", { hasText: "BTC/USD" }));
await page.selectOption("#f-symbol", "BTC/USD");
t0 = Date.now();
await say("Same agents, another market: cover against Bitcoin rising.", 300);
await c.click(preset("Hedge a rise"));
await c.zoom("#feed", 1.45);
const second = await event(t0, (e) => (e.agent === "buyer" && (e.kind === "buy" || e.kind === "reject")) || e.kind === "error");
await say(
  second.kind === "buy"
    ? "Quoted, checked and paid, with no human in the loop."
    : /^Offer/.test(second.msg)
      ? "This time the buyer's AI says no. It reasons that the stale feed makes a payout unlikely, so the cover is not worth its price."
      : "No deal this time, and the feed shows the reason."
);
await idle();

// 4. The audit trail.
await c.zoom(null, 1);
await c.moveTo("#audit");
await c.zoom("#audit", 1.5);
await say("Every decision, refusals included, is written to a Hedera Consensus Service topic that anyone can read.");
await c.zoom(null, 1);

// 5. Settlement of the first policy.
await c.click(page.locator("#mkt-sel button", { hasText: SYMBOL }));
const settledNow = async () => (await state()).policies.find((p) => p.id === first.id && p.status === "settled");
await c.moveTo(firstRow());
await c.zoom(firstRow(), 1.3);
await say(
  (await settledNow())
    ? "The first policy has expired, and a keeper has settled it against the Chainlink price. Anyone may call that function."
    : "The first policy is expiring. A keeper settles it against the Chainlink price. Anyone may call that function."
);
let settled;
for (const end = Date.now() + 240_000; Date.now() < end; ) {
  if ((settled = await settledNow())) break;
  await c.hold(500);
}
if (!settled) throw new Error("the first policy did not settle in time: retake");
await c.hold(2500); // let the dashboard draw the result
await say(
  settled.payout > 0
    ? "Settled. The on-chain price finished below the strike, so the vault paid the buyer's claim automatically."
    : "Settled. The on-chain price finished above the strike, so no claim is due and the vault keeps the premium."
);
await c.zoom(null, 1);

// 6. The same settlement on a public explorer.
if (settled.settleTx) {
  await c.goto(`https://hashscan.io/testnet/transaction/${settled.settleTx}`, page.getByText("Transfers").first());
  await mountCaption();
  await c.hold(1500);
  await say("Here is that settlement on HashScan, Hedera's public explorer.");
}
await say("Both agents here are ours and this is testnet. Every payment, policy and refusal you saw is on-chain. This is Backstop.", 2500);

await c.stop();
await close();

// The captions, as subtitles and as a script to read from.
const stamp = (s) => {
  const ms = Math.round(s * 1000);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
const dir = new URL("./clips/backstop-demo/", import.meta.url).pathname;
fs.writeFileSync(dir + "captions.srt", captions.map((k, i) => `${i + 1}\n${stamp(k.from)} --> ${stamp(k.to)}\n${k.text}\n`).join("\n"));
fs.writeFileSync(
  dir + "script.txt",
  captions.map((k) => `${Math.floor(k.from / 60)}:${String(Math.floor(k.from % 60)).padStart(2, "0")}  ${k.text}`).join("\n") + "\n"
);
console.log(`done: ${dir}clip.mp4`);
