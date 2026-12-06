// x402 demo: the buyer agent pays the underwriter's risk feed in HBAR on Hedera testnet.
// Usage: node scripts/x402-demo.mjs [url=http://localhost:4020] [symbol=HBAR/USD]
//   (the server must be running with mountRiskFeed wired in; BUYER_KEY comes from .env)
import "dotenv/config";
import { buyRiskFeed, X402_NETWORK } from "../src/x402.mjs";

const url = (process.argv[2] || process.env.X402_URL || "http://localhost:4020").replace(/\/$/, "");
const symbol = process.argv[3] || "HBAR/USD";
const target = `${url}/risk/${encodeURIComponent(symbol)}`;

// 1. Unpaid request: show the 402 and its payment requirements.
const unpaid = await fetch(target, { headers: { accept: "application/json" } });
console.log(`GET ${target} (no payment) -> HTTP ${unpaid.status}`);
const pr = unpaid.headers.get("payment-required");
if (unpaid.status !== 402 || !pr) {
  console.error("Expected a 402 with a PAYMENT-REQUIRED header. Body:", await unpaid.text());
  process.exit(1);
}
const required = JSON.parse(Buffer.from(pr, "base64").toString());
console.log("payment requirements:", JSON.stringify(required.accepts, null, 2));

// 2. Paid request: sign the HBAR transfer, retry with PAYMENT-SIGNATURE, get the data.
try {
  const { data, payment } = await buyRiskFeed({ url, symbol, key: process.env.BUYER_KEY, accountId: process.env.BUYER_ACCOUNT_ID, log: (e) => console.log(`[${e.agent}] ${e.kind}: ${e.msg}${e.tx ? "  tx " + e.tx : ""}`) });
  console.log("\nrisk feed:", JSON.stringify(data, null, 2));
  console.log("\npayment:", JSON.stringify(payment, null, 2));
  if (payment.transactionId) {
    const net = X402_NETWORK.split(":")[1];
    console.log(`\nexplorer: https://hashscan.io/${net}/transaction/${payment.transactionId}`);
    console.log(`mirror:   https://${net === "mainnet" ? "mainnet-public" : net}.mirrornode.hedera.com/api/v1/transactions/${payment.transactionId.replace("@", "-").replace(/\.(\d+)$/, "-$1")}`);
  }
  process.exit(0);
} catch (e) {
  console.error("\nFAILED:", e.message);
  process.exit(1);
}
