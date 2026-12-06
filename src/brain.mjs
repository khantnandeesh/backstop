// Optional LLM judgement layer for both agents (Claude, via the official SDK).
// The model never gets the last word on safety: hard guardrails run before it, and its
// output is clamped to fixed bounds. With no ANTHROPIC_API_KEY the agents run on rules alone.
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";

const MODEL = process.env.BACKSTOP_MODEL || "claude-opus-5-5";
export const llmEnabled = () => Boolean(process.env.ANTHROPIC_API_KEY) && !process.env.BACKSTOP_NO_LLM;
export const LOADING_BOUNDS = [-0.1, 0.5];

let client;
const getClient = () =>
  (client ||= new Anthropic({ baseURL: process.env.BACKSTOP_ANTHROPIC_BASE_URL || "https://api.anthropic.com", timeout: 40_000, maxRetries: 1 }));

async function decide(system, facts, schema) {
  const response = await getClient().messages.parse({
    model: MODEL,
    max_tokens: 4000,
    output_config: { effort: "low", format: zodOutputFormat(schema) },
    system,
    messages: [{ role: "user", content: JSON.stringify(facts, null, 1) }],
  });
  if (response.stop_reason === "refusal" || !response.parsed_output) throw new Error(`no decision (stop_reason ${response.stop_reason})`);
  return response.parsed_output;
}

const UNDERWRITER_SYSTEM = `You are the risk officer of an autonomous insurance desk that sells short-dated price cover to other AI agents on Hedera.

A cover is a cash-settled put or call. It pays the buyer in HBAR if, at expiry, the on-chain Chainlink feed is below (put) or above (call) the strike. The feed only updates when the live market price moves about 0.5% away from its last answer, so between updates it is stale. Buyers can see both prices and may ask for cover that is already in the money against the stale answer; that is the desk's main way to lose money.

A pricing model has already produced a fair value and a proposed loading, and hard limits on notional, collateral and exposure have already passed. Your job is the judgement the model cannot make: read the whole situation, including how the desk's recent policies turned out, and either decline the request or adjust the loading.

Rules for your answer:
- "loading_adjustment" is added to the proposed loading multiplier. It must be between ${LOADING_BOUNDS[0]} and ${LOADING_BOUNDS[1]}. Use 0 when the proposed price is right.
- Decline only when you would not want this risk at any price inside that range, and say what makes it so.
- Raise the loading when the model looks too generous for this situation: for example when recent policies of this kind paid out more than they earned, when the basis is drifting towards the buyer, or when volatility is rising faster than the model's window shows.
- Lower it when the request offsets the desk's existing exposure or the risk is plainly smaller than the model assumes.
- "reasoning" is read by the buyer agent and by people auditing the desk. Two or three plain sentences that name the numbers you relied on. No hedging language and no restating of these instructions.`;

const UnderwriterDecision = z.object({
  decision: z.enum(["quote", "decline"]),
  loading_adjustment: z.number(),
  reasoning: z.string(),
});

export async function underwriterJudgement(facts) {
  const d = await decide(UNDERWRITER_SYSTEM, facts, UnderwriterDecision);
  d.loading_adjustment = Math.min(LOADING_BOUNDS[1], Math.max(LOADING_BOUNDS[0], Number(d.loading_adjustment) || 0));
  return d;
}

const BUYER_SYSTEM = `You are a treasury agent that hedges price risk for the positions you hold or owe. You have been given a task (what to protect, for how long) and an offer of cover from an underwriter agent.

Your own checks have already confirmed that the offer is signed by the vault's underwriter key and that the vault holds enough free collateral to pay the maximum claim. You have your own fair-value estimate from your own market data, and a hard price limit you may not exceed.

Decide whether to accept or reject the offer. Weigh the premium against your own fair value and against what the hedge is worth for the task: cover that costs little relative to the loss it protects against is worth buying even above fair value, and cover whose payoff you do not expect to need is not worth buying at any price. If the underwriter's stated reasoning reveals something about the market you had not priced, take it into account, but do not take its numbers on trust where they differ from yours.

"reasoning" is logged publicly. Two or three plain sentences that name the numbers you relied on.`;

const BuyerDecision = z.object({ decision: z.enum(["accept", "reject"]), reasoning: z.string() });
export const buyerJudgement = (facts) => decide(BUYER_SYSTEM, facts, BuyerDecision);
