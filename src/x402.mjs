// x402 on Hedera testnet: the underwriter sells a paid "risk feed" to other agents, paid in HBAR.
//
// Seller  : mountRiskFeed(app, { log })  -> GET /risk/:symbol  (or GET /risk?symbol=HBAR/USD)
// Buyer   : buyRiskFeed({ url, symbol, key }) -> { data, payment: { transactionId, amount, ... } }
//
// Protocol: x402 v2, scheme "exact", network "hedera:testnet", asset 0.0.0 (HBAR, amount in tinybars).
// The buyer only SIGNS a TransferTransaction (buyer -> underwriter) whose fee payer is the facilitator;
// the facilitator co-signs, submits it to Hedera and reports the transaction id. No gRPC from this process.
import "dotenv/config";
import { ethers } from "ethers";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { x402Client, wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme as HederaServerScheme } from "@x402/hedera/exact/server";
import { ExactHederaScheme as HederaClientScheme } from "@x402/hedera/exact/client";
import { FEEDS } from "./config.mjs";
import { snapshot } from "./market.mjs";
import { fairValue } from "./pricing.mjs";

export const X402_NETWORK = process.env.X402_NETWORK || "hedera:testnet";
// Public facilitators that list hedera:testnet in /supported (checked 2026-12):
//   https://x402.org/facilitator          (fee payer 0.0.9185802)  <- default
//   https://api.testnet.blocky402.com     (fee payer 0.0.7162784)
export const X402_FACILITATOR_URL = process.env.X402_FACILITATOR_URL || "https://x402.org/facilitator";
export const RISK_FEED_PRICE_HBAR = Number(process.env.RISK_FEED_PRICE_HBAR || 0.05);
const PRICE_TINYBARS = String(Math.round(RISK_FEED_PRICE_HBAR * 1e8));
const HBAR = "0.0.0";
const MIRROR = process.env.MIRROR_URL || (X402_NETWORK === "hedera:mainnet" ? "https://mainnet-public.mirrornode.hedera.com" : "https://testnet.mirrornode.hedera.com");
const HEDERA_RPC = process.env.HEDERA_RPC_URL || (X402_NETWORK === "hedera:mainnet" ? "https://mainnet.hashio.io/api" : "https://testnet.hashio.io/api");
const HEDERA_CHAIN_ID = X402_NETWORK === "hedera:mainnet" ? 295 : 296;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hbar = (tinybars) => Number(tinybars) / 1e8;

// ---- Hedera account lookup (EVM alias -> 0.0.x) via the mirror node ----
async function mirrorAccount(idOrEvmAddress) {
  const r = await fetch(`${MIRROR}/api/v1/accounts/${idOrEvmAddress}?transactions=false`, { signal: AbortSignal.timeout(10000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`mirror node ${r.status} for ${idOrEvmAddress}`);
  return r.json();
}
const accountIdCache = new Map();
/** Resolve an EVM address (or 0.0.x) to a Hedera account id. Throws a readable error if the account does not exist yet. */
export async function hederaAccountId(idOrEvmAddress) {
  if (/^\d+\.\d+\.\d+$/.test(idOrEvmAddress)) return idOrEvmAddress;
  const k = idOrEvmAddress.toLowerCase();
  if (accountIdCache.has(k)) return accountIdCache.get(k);
  const a = await mirrorAccount(idOrEvmAddress);
  if (!a?.account) throw new Error(`Hedera account for ${idOrEvmAddress} does not exist on ${X402_NETWORK} yet (fund it with HBAR first)`);
  accountIdCache.set(k, a.account);
  return a.account;
}

// ---- the product: an ATM, 10-minute risk read on one market ----
export async function riskFeed(symbol) {
  const m = await snapshot(symbol);
  const fv = (isPut) => fairValue({ live: m.live, oracle: m.oracle.price, strike: m.live, isPut, seconds: 600, sigma: m.sigma, deviation: m.deviation });
  const put = fv(true), call = fv(false);
  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  return {
    symbol,
    live: m.live,
    oracle: m.oracle.price,
    oracleUpdatedAt: m.oracle.updatedAt,
    basisBps: r4((m.live / m.oracle.price - 1) * 1e4),
    vol: r4(m.sigma),
    regime: m.regime,
    pUpdate10m: r4(put.pUpdate),
    indicativeRateBps: { put: r4(put.fair * 1e4), call: r4(call.fair * 1e4) },
    at: Date.now(),
  };
}

function symbolOf(req) {
  // /risk/HBAR%2FUSD, /risk/HBAR-USD, /risk?symbol=HBAR/USD
  const raw = String(req.params.symbol || req.query.symbol || Object.keys(FEEDS)[0]);
  const s = raw.toUpperCase().replace(/[-_]/g, "/");
  return FEEDS[s] ? s : FEEDS[raw] ? raw : null;
}

/**
 * Register the paid risk feed on an express app.
 * @param app  express app
 * @param opts { log({agent,kind,msg,tx}), payTo?: "0.0.x" | "0x..." , facilitatorUrl? }
 */
export function mountRiskFeed(app, { log = () => {}, payTo, facilitatorUrl = X402_FACILITATOR_URL } = {}) {
  const payToRef = payTo || process.env.X402_PAY_TO || (process.env.UNDERWRITER_KEY ? new ethers.Wallet(process.env.UNDERWRITER_KEY).address : null);
  if (!payToRef) throw new Error("x402: set UNDERWRITER_KEY or X402_PAY_TO");

  const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitatorUrl, timeoutMs: 60000 })).register(X402_NETWORK, new HederaServerScheme());
  server.onAfterSettle(async ({ result, requirements }) => {
    if (!result?.success) return;
    log({ agent: "underwriter", kind: "x402", tx: result.transaction, msg: `Risk feed sold over x402: ${hbar(requirements.amount)} HBAR received from ${result.payer || "buyer"} on ${result.network} (settled by ${new URL(facilitatorUrl).host}).` });
  });
  server.onSettleFailure(async ({ error }) => {
    log({ agent: "underwriter", kind: "error", msg: `x402 settlement failed: ${error?.message || error}` });
  });

  const route = {
    accepts: {
      scheme: "exact",
      network: X402_NETWORK,
      payTo: () => hederaAccountId(payToRef), // 0.0.x of the underwriter, looked up lazily (the account may be created later)
      price: { amount: PRICE_TINYBARS, asset: HBAR }, // tinybars
      maxTimeoutSeconds: 180,
    },
    description: "Backstop underwriter risk feed: live vs oracle basis, realised vol, regime, P(oracle update in 10m), indicative ATM cover rates",
    mimeType: "application/json",
    unpaidResponseBody: () => ({ contentType: "application/json", body: { error: "payment required", price: `${RISK_FEED_PRICE_HBAR} HBAR`, network: X402_NETWORK, protocol: "x402 v2 (see PAYMENT-REQUIRED header)" } }),
  };

  // Validate before charging anything: unknown market -> 404, seller account missing -> 503.
  const guard = async (req, res, next) => {
    const symbol = symbolOf(req);
    if (!symbol) return res.status(404).json({ error: "unknown market", markets: Object.keys(FEEDS) });
    try { await hederaAccountId(payToRef); } catch (e) { return res.status(503).json({ error: `x402 seller not ready: ${e.message}` }); }
    req.riskSymbol = symbol;
    next();
  };
  const handler = async (req, res) => {
    try { res.json(await riskFeed(req.riskSymbol)); } catch (e) { res.status(500).json({ error: e.message }); }
  };
  const pay = paymentMiddleware({ "GET /risk": route, "GET /risk/*": route }, server);
  app.get("/risk", guard, pay, handler);
  app.get("/risk/:symbol", guard, pay, handler);
  return { network: X402_NETWORK, facilitatorUrl, priceHbar: RISK_FEED_PRICE_HBAR, payTo: payToRef };
}

// An EVM-alias account that has only ever received HBAR is "hollow": it has no key on the ledger, so the
// facilitator cannot verify its signature. One EVM transaction signed by the key completes the account.
async function ensureAccountKey(wallet, say) {
  let a = await mirrorAccount(wallet.address);
  if (!a?.account) throw new Error(`Hedera account for ${wallet.address} does not exist on ${X402_NETWORK} yet (fund it with HBAR first)`);
  if (a.key?.key) return a.account;
  say("info", `Hedera account ${a.account} has no key on the ledger yet (hollow alias account). Sending one tiny self-transfer to activate it.`);
  const provider = new ethers.JsonRpcProvider(HEDERA_RPC, HEDERA_CHAIN_ID, { staticNetwork: true, batchMaxCount: 1 });
  const tx = await wallet.connect(provider).sendTransaction({ to: wallet.address, value: 10n ** 10n }); // 1 tinybar
  await tx.wait();
  for (let i = 0; i < 15 && !a.key?.key; i++) { await sleep(1500); a = await mirrorAccount(wallet.address); }
  if (!a.key?.key) throw new Error(`account ${a.account} still has no key after activation tx ${tx.hash}`);
  return a.account;
}

/**
 * Buyer side of the x402 flow: GET -> 402 -> sign a Hedera HBAR transfer -> retry with PAYMENT-SIGNATURE -> data.
 * @returns { data, payment: { transactionId, amount, amountHbar, asset, payTo, payer, network } }
 */
export async function buyRiskFeed({ url = `http://localhost:${process.env.PORT || 4020}`, symbol = "HBAR/USD", key = process.env.BUYER_KEY, accountId, maxHbar = 1, log } = {}) {
  if (!key) throw new Error("buyRiskFeed: buyer key missing (BUYER_KEY)");
  const say = (kind, msg, extra = {}) => log?.({ t: Date.now(), agent: "buyer", kind, msg, ...extra });
  const wallet = new ethers.Wallet(key);
  accountId ||= await ensureAccountKey(wallet, say); // pass accountId ("0.0.x") to skip the mirror-node lookup

  const signer = createClientHederaSigner(accountId, PrivateKey.fromStringECDSA(key.replace(/^0x/, "")), { network: X402_NETWORK });
  // HBAR is not one of the client's "default assets" (USDC), so it has to be allowed explicitly, with a hard cap.
  const client = new x402Client()
    .register(X402_NETWORK, new HederaClientScheme(signer))
    .setSpendControls({ allowedAssets: [{ network: X402_NETWORK, asset: HBAR, maxAmountPerPayment: String(Math.round(maxHbar * 1e8)) }] });
  let chosen = null;
  client.onAfterPaymentCreation(async (ctx) => { chosen = ctx.selectedRequirements; });

  const target = `${url.replace(/\/$/, "")}/risk/${encodeURIComponent(symbol)}`;
  const res = await wrapFetchWithPayment(fetch, client)(target, { headers: { accept: "application/json" } });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) {
    let why = data?.error || text;
    const pr = res.headers.get("payment-required");
    if (pr) { try { why = JSON.parse(Buffer.from(pr, "base64").toString()).error || why; } catch {} }
    throw new Error(`x402 risk feed purchase failed (HTTP ${res.status}): ${typeof why === "string" ? why : JSON.stringify(why)}`);
  }
  const hdr = res.headers.get("payment-response") || res.headers.get("x-payment-response");
  const settle = hdr ? decodePaymentResponseHeader(hdr) : null;
  const payment = {
    transactionId: settle?.transaction || null,
    amount: chosen?.amount || null, // tinybars
    amountHbar: chosen ? hbar(chosen.amount) : null,
    asset: chosen?.asset || HBAR,
    payTo: chosen?.payTo || null,
    payer: settle?.payer || accountId,
    network: settle?.network || X402_NETWORK,
  };
  say("x402", `Paid ${payment.amountHbar} HBAR over x402 for the underwriter's ${symbol} risk feed: basis ${data.basisBps} bps, vol ${(data.vol * 100).toFixed(1)}%, regime ${data.regime}, indicative put ${data.indicativeRateBps?.put} bps.`, { tx: payment.transactionId });
  return { data, payment };
}
