// Registers both agents in the ERC-8004 IdentityRegistry on Hedera testnet and prints their agent ids.
import { ethers } from "ethers";
import { provider, gasFor } from "../src/config.mjs";
const REGISTRY = process.env.IDENTITY_REGISTRY || "0x8004A818BFB912233c491871b3d84c89A494BD9e";
const BASE = process.env.AGENT_CARD_BASE || "https://raw.githubusercontent.com/khantnandeesh/backstop/main/agents";
const abi = ["function register(string agentURI) returns (uint256)", "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"];
for (const [role, key] of [["underwriter", process.env.UNDERWRITER_KEY], ["buyer", process.env.BUYER_KEY]]) {
  if (process.argv[2] && process.argv[2] !== role) continue;
  const wallet = new ethers.Wallet(key, provider);
  const registry = new ethers.Contract(REGISTRY, abi, wallet);
  const uri = `${BASE}/${role}.json`;
  const tx = await registry.register(uri, await gasFor(registry.register, [uri]));
  const rc = await tx.wait();
  const minted = rc.logs.map((l) => { try { return registry.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === "Transfer");
  console.log(role, "agentId", minted ? minted.args.tokenId.toString() : "?", "tx", tx.hash);
}
