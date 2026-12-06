// Generates throwaway testnet keys into .env (never commit .env).
import { ethers } from "ethers";
import fs from "node:fs";
if (fs.existsSync(".env")) { console.log(".env already exists, not overwriting"); process.exit(0); }
const u = ethers.Wallet.createRandom(), b = ethers.Wallet.createRandom();
fs.writeFileSync(".env", [
  "RPC_URL=https://testnet.hashio.io/api",
  "CHAIN_ID=296",
  "UNDERWRITER_KEY=" + u.privateKey,
  "BUYER_KEY=" + b.privateKey,
  "VAULT_ADDRESS=",
  "PORT=4020",
  "",
].join("\n"));
console.log("underwriter (fund this one):", u.address);
console.log("buyer:", b.address);
