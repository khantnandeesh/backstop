// The small set of chain operations the agents need, bound to Tachi Signet.
// local-test.mjs provides the same interface on an in-process EVM so the agent logic can be tested offline.
import { CHAIN_ID, client, iface, read, callContract, liveSpot, minuteCloses, feedAnswer } from "./config.mjs";

export function tachiChain() {
  return {
    chainId: CHAIN_ID,
    iface,
    read,
    async send(agent, name, to, fn, args, label) {
      const r = await callContract(agent, name, to, fn, args, label);
      return { hash: r.hash, logs: r.receipt.logs || [], link: r.link };
    },
    receiptLogs: async (hash) => (await client.getEvmReceipt(hash.replace(/^0x/, ""))).logs || [],
    now: async () => Number((await client.getNodeInfo()).latest_block_time), // block.timestamp of the latest block
    liveSpot,
    minuteCloses,
    feedAnswer,
  };
}
