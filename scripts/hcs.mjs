// Creates the HCS audit topic and records HEDERA_ACCOUNT_ID + HCS_TOPIC_ID in .env.
import "dotenv/config";
import fs from "node:fs";
import { ethers } from "ethers";
import { Client, PrivateKey, TopicCreateTransaction } from "@hashgraph/sdk";
const addr = new ethers.Wallet(process.env.UNDERWRITER_KEY).address;
const acc = await (await fetch(`https://testnet.mirrornode.hedera.com/api/v1/accounts/${addr}`)).json();
if (!acc.account) throw new Error("account not found on mirror node: fund " + addr + " first");
const client = process.env.HCS_WEB ? (await import(new URL("../node_modules/@hashgraph/sdk/lib/client/WebClient.js", import.meta.url).href)).default.forTestnet() : Client.forTestnet();
client.setOperator(acc.account, PrivateKey.fromStringECDSA(process.env.UNDERWRITER_KEY.replace(/^0x/, "")));
const tx = await new TopicCreateTransaction().setTopicMemo("Backstop agent decision log").execute(client);
const topicId = (await tx.getReceipt(client)).topicId.toString();
let env = fs.readFileSync(".env", "utf8").replace(/^(HEDERA_ACCOUNT_ID|HCS_TOPIC_ID)=.*\n/gm, "");
fs.writeFileSync(".env", env.trimEnd() + `\nHEDERA_ACCOUNT_ID=${acc.account}\nHCS_TOPIC_ID=${topicId}\n`);
console.log("account", acc.account, "topic", topicId);
client.close();
