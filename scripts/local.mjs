// Local chain for development: ganache + a mock price feed. Writes .env.local and keeps running.
import ganache from "ganache";
import { ethers } from "ethers";
import fs from "node:fs";
const U = "0x" + "11".repeat(32), B = "0x" + "22".repeat(32);
const server = ganache.server({ chain: { chainId: 31337 }, wallet: { accounts: [{ secretKey: U, balance: "0x" + (10n ** 21n).toString(16) }, { secretKey: B, balance: "0x" + (10n ** 21n).toString(16) }] }, logging: { quiet: true } });
await server.listen(8545);
const provider = new ethers.JsonRpcProvider("http://127.0.0.1:8545", 31337, { staticNetwork: true });
const w = new ethers.Wallet(U, provider);
const { abi, bytecode } = JSON.parse(fs.readFileSync("build/MockFeed.json", "utf8"));
const spot = Number((await (await fetch("https://api.coinbase.com/v2/prices/HBAR-USD/spot")).json()).data.amount);
const feed = await new ethers.ContractFactory(abi, bytecode, w).deploy(8, BigInt(Math.round(spot * 1e8)));
await feed.deploymentTransaction().wait();
const FEEDS = { "HBAR/USD": { feed: await feed.getAddress(), product: "HBAR-USD", decimals: 8, deviation: 0.005 } };
fs.writeFileSync(".env.local", `RPC_URL=http://127.0.0.1:8545\nCHAIN_ID=31337\nUNDERWRITER_KEY=${U}\nBUYER_KEY=${B}\nVAULT_ADDRESS=\nPORT=4021\nMIN_DURATION=10\nFEEDS_JSON=${JSON.stringify(FEEDS)}\n`);
console.log("local chain ready, feed", FEEDS["HBAR/USD"].feed, "price", spot);
