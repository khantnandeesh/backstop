import test from "node:test";
import assert from "node:assert/strict";
import { blackScholes, fairValue, payoffFraction, realisedVol, normCdf } from "../src/pricing.mjs";

test("normCdf is symmetric and bounded", () => {
  assert.ok(Math.abs(normCdf(0) - 0.5) < 1e-6);
  assert.ok(Math.abs(normCdf(1.96) - 0.975) < 1e-3);
  assert.ok(Math.abs(normCdf(-1.3) + normCdf(1.3) - 1) < 1e-6);
});

test("Black-Scholes satisfies put-call parity at zero rates", () => {
  const a = { spot: 0.05, strike: 0.049, sigma: 0.9, seconds: 3600 };
  const call = blackScholes({ ...a, isPut: false }), put = blackScholes({ ...a, isPut: true });
  assert.ok(Math.abs(call - put - (a.spot - a.strike)) < 1e-9);
});

test("payoff mirrors the contract: zero out of the money, proportional in the money", () => {
  assert.equal(payoffFraction({ isPut: true, strike: 100, price: 101 }), 0);
  assert.ok(Math.abs(payoffFraction({ isPut: true, strike: 100, price: 80 }) - 0.25) < 1e-12);
  assert.equal(payoffFraction({ isPut: false, strike: 100, price: 99 }), 0);
  assert.ok(Math.abs(payoffFraction({ isPut: false, strike: 100, price: 110 }) - 0.1) < 1e-12);
});

test("a stale oracle that already favours the buyer is priced in", () => {
  // Live is 30 bps above the oracle. A put struck at live is already in the money against the oracle.
  const base = { live: 1.003, oracle: 1.0, strike: 1.003, isPut: true, sigma: 0.8, deviation: 0.005 };
  const short = fairValue({ ...base, seconds: 30 });
  assert.ok(short.pUpdate < 0.05, "feed is unlikely to update in 30s");
  assert.ok(short.fair > 0.0025, "fair value is close to the 30 bps already owed");
  const atOracle = fairValue({ ...base, live: 1.0, strike: 1.0, seconds: 30 });
  assert.ok(atOracle.fair < short.fair / 10, "with no basis the same cover is nearly free");
});

test("the feed is certain to update once live is outside its deviation band", () => {
  const fv = fairValue({ live: 1.01, oracle: 1.0, strike: 1.01, isPut: true, seconds: 600, sigma: 0.8, deviation: 0.005 });
  assert.equal(fv.pUpdate, 1);
});

test("longer cover and higher volatility cost more", () => {
  const a = { live: 1, oracle: 1, strike: 1, isPut: true, deviation: 0.005 };
  assert.ok(fairValue({ ...a, seconds: 3600, sigma: 0.8 }).fair > fairValue({ ...a, seconds: 600, sigma: 0.8 }).fair);
  assert.ok(fairValue({ ...a, seconds: 3600, sigma: 1.6 }).fair > fairValue({ ...a, seconds: 3600, sigma: 0.8 }).fair);
});

test("realised volatility of a flat series is zero", () => {
  assert.equal(realisedVol([1, 1, 1, 1, 1], 60), 0);
  assert.equal(realisedVol([1, 1.01], 60), null);
});
