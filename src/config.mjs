import "dotenv/config";
import { ethers } from "ethers";
import fs from "node:fs";

export const CHAIN_ID = Number(process.env.CHAIN_ID || 296);
export const RPC_URL = process.env.RPC_URL || "https://testnet.hashio.io/api";
export const IS_HEDERA = CHAIN_ID === 296 || CHAIN_ID === 295;
// Hedera: the EVM sees tinybars (8 decimals) but JSON-RPC tx values are weibars (18 decimals).
export const DECIMALS = IS_HEDERA ? 8 : 18;
export const VALUE_SCALE = IS_HEDERA ? 10n ** 10n : 1n;
export const PORT = Number(process.env.PORT || 4020);
export const EXPLORER = IS_HEDERA ? (CHAIN_ID === 296 ? "https://hashscan.io/testnet" : "https://hashscan.io/mainnet") : null;

export const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true, batchMaxCount: 1 });
export const vaultArtifact = () => JSON.parse(fs.readFileSync(new URL("../build/BackstopVault.json", import.meta.url), "utf8"));
export const FEED_ABI = [
  "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)",
  "function decimals() view returns (uint8)",
];

// Chainlink data feeds on Hedera testnet + the Coinbase product used as the live (off-chain) price.
const HEDERA_TESTNET_FEEDS = {
  "HBAR/USD": { feed: "0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a", product: "HBAR-USD", decimals: 8, deviation: 0.005 },
  "BTC/USD": { feed: "0x058fE79CB5775d4b167920Ca6036B824805A9ABd", product: "BTC-USD", decimals: 8, deviation: 0.005 },
  "ETH/USD": { feed: "0xb9d461e0b962aF219866aDfA7DD19C52bB9871b9", product: "ETH-USD", decimals: 8, deviation: 0.005 },
};
export const FEEDS = process.env.FEEDS_JSON ? JSON.parse(process.env.FEEDS_JSON) : HEDERA_TESTNET_FEEDS;

export const toUnits = (x) => ethers.parseUnits(Number(x).toFixed(DECIMALS > 8 ? 8 : DECIMALS), DECIMALS);
export const fromUnits = (x) => Number(ethers.formatUnits(x, DECIMALS));
export const toValue = (units) => units * VALUE_SCALE; // contract units -> tx value
export const balanceOf = async (addr) => fromUnits((await provider.getBalance(addr)) / VALUE_SCALE);

export const QUOTE_TUPLE =
  "tuple(address buyer,address feed,bool isPut,uint256 notional,uint256 premium,uint256 maxPayout,int256 strike,uint64 duration,uint64 validUntil,uint256 nonce,bytes32 rationale)";
export function quoteDigest(vault, q) {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "address", QUOTE_TUPLE], [CHAIN_ID, vault, q]));
}
export const jsonSafe = (o) => JSON.parse(JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

// Hedera charges for at least 80% of the gas limit, so estimate instead of using generous fixed limits.
export async function gasFor(fn, args = [], overrides = {}, buffer = 1.2) {
  const est = await fn.estimateGas(...args, overrides);
  return { ...overrides, gasLimit: BigInt(Math.ceil(Number(est) * buffer)) };
}
