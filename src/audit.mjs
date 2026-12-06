// Optional audit trail on Hedera Consensus Service. Enabled when HCS_TOPIC_ID + HEDERA_ACCOUNT_ID are set.
let client = null, topicId = null, sdk = null, count = 0, failed = null;
export async function initAudit() {
  if (!process.env.HCS_TOPIC_ID || !process.env.HEDERA_ACCOUNT_ID) return;
  try {
    sdk = await import("@hashgraph/sdk");
    // HCS_WEB=1 uses the gRPC-web proxies over HTTPS (for networks that block port 50211).
    client = process.env.HCS_WEB ? (await import(new URL("../node_modules/@hashgraph/sdk/lib/client/WebClient.js", import.meta.url).href)).default.forTestnet() : sdk.Client.forTestnet();
    client.setOperator(process.env.HEDERA_ACCOUNT_ID, sdk.PrivateKey.fromStringECDSA(process.env.UNDERWRITER_KEY.replace(/^0x/, "")));
    topicId = process.env.HCS_TOPIC_ID;
    // Start the counter from what is already on the topic (latest sequence number on the mirror node).
    const last = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/topics/${topicId}/messages?order=desc&limit=1`).then((r) => r.json()).catch(() => null);
    count = last?.messages?.[0]?.sequence_number || 0;
  } catch (e) { failed = e.message; client = null; }
}
export async function audit(entry) {
  if (!client) return;
  try {
    const message = JSON.stringify({ t: entry.t, agent: entry.agent, kind: entry.kind, msg: entry.msg, tx: entry.tx }).slice(0, 1000);
    await new sdk.TopicMessageSubmitTransaction({ topicId, message }).execute(client);
    count++;
  } catch (e) { failed = e.message; }
}
export const auditInfo = () => ({ topicId, messages: count, error: failed });
await initAudit();
