# ETHGlobal submission text

Deadline: Sunday 6 December 2026, 12:00 pm EST (17:00 UTC, 10:30 pm IST). Late submissions are not accepted.

## Create project (first step of the form)
- Project name: Backstop
- Category: DeFi
- Emoji: any; a shield fits

## Track
Classic (From Scratch), entered for "Finalist and Partner Prizes". Every commit is from 6 December; hacking opened on 3 December.

## Project name
Backstop

## Links
- Live deployment: https://khantnandeesh.github.io/backstop/
- Source code: https://github.com/khantnandeesh/backstop

The live page needs no backend: it reads the vault, the Chainlink feeds and the HCS decision log from Hedera in the browser, and its form runs the underwriter's guardrails and pricing model on live data. It is rebuilt with `npm run publish-site`.

## Short description (max ~100 chars)
Execution insurance for AI agents: one agent sells price cover, another buys it, Hedera settles.

## Description
Agents that hold or owe a volatile asset between deciding and settling carry price risk they cannot hedge. Options desks do not serve a three-dollar position for ten minutes.

Backstop is a market for that cover. A buyer agent asks for it ("protect 50 HBAR against HBAR/USD falling for the next 10 minutes"). An underwriter agent reads the live price, realised volatility, the on-chain oracle and its own book, decides whether to take the risk, and answers with HTTP 402 and a signed quote. The buyer checks the quote against its own model, verifies on-chain that the vault can pay, and pays the premium to the BackstopVault contract on Hedera. That opens the policy and locks collateral. At expiry anyone can call settle: the contract reads the Chainlink feed on Hedera and pays the claim to the buyer in HBAR.

Both agents reason with an LLM inside hard limits. The underwriter's risk officer reviews each proposed price against the desk's recent results and can decline or move the loading within fixed bounds. The buyer's LLM decides whether the cover is worth its price for the task, and reads the underwriter's reasoning when it does. Neither can override a guardrail.

The underwriter prices the oracle's lag. Policies settle on an on-chain feed that only moves when the live price deviates 0.5% from its last answer, so between updates the feed is stale and a buyer can ask for cover that is already in the money against it. The underwriter models the payoff as a mixture (feed updates before expiry or it does not), refuses blatant oracle-lag snipes with a stated reason, skews its price against the side that crowds its book, and loads for utilisation and volatility stress. Every quote and refusal carries a plain-language rationale. Its hash is stored on-chain with the policy and the full text is published to a Hedera Consensus Service topic.

Before asking for a quote, the buyer agent pays the underwriter 0.05 HBAR over x402 for its risk feed, and both agents hold ERC-8004 identities on Hedera testnet.

## How it's made
- `BackstopVault.sol` on the Hedera testnet EVM holds collateral, verifies the underwriter's ECDSA-signed quote, opens policies, and settles them against Chainlink data feeds (HBAR/USD, BTC/USD, ETH/USD). It enforces solvency itself: a policy cannot be opened unless the vault balance covers every open policy's maximum payout.
- The underwriter and buyer are separate Node agents that only talk over HTTP. The quote endpoint returns 402 with payment requirements; the payment proof is the `buyCover` transaction hash.
- Pricing is Black-Scholes on realised volatility from one-minute candles, mixed with the known payoff at the stale oracle answer, weighted by the probability that the live price reaches the feed's deviation band before expiry.
- A keeper loop settles expired policies. The agents log every decision to a Hedera Consensus Service topic through `@hashgraph/sdk`.
- The underwriter also sells a risk feed over real x402 v2 (`exact` scheme, `hedera:testnet`, HBAR, settled by the x402.org facilitator) using `@x402/hedera`; the buyer agent pays for it before each quote.
- Both agents are registered in the ERC-8004 IdentityRegistry on Hedera testnet (agentIds 522 and 521).
- The LLM judgement layer (`src/brain.mjs`) returns a schema-checked decision and the code clamps it: decline, or a loading change between -0.10 and +0.50. It runs on Claude through the Anthropic SDK or on Gemini; the live testnet runs used Gemini 2.5 Flash on Vertex AI. If the model call fails the agents fall back to the deterministic layers.
- One workaround: Hedera's EVM sees tinybars (8 decimals) while JSON-RPC values are weibars (18 decimals), so the agents convert between the two on every payable call.

## Partner prizes to select
Hedera only. One partner counts once and covers all of its tracks. The track this project qualifies for is "Smartest DeFi Agent". It does not qualify for "Most Profitable Agent", which requires revenue "from counterparties other than the builder" (both agents here are ours), or for "Built on Hedera", which is for Continuity projects.

### How we used Hedera (answer for the Hedera prize)
Backstop runs entirely on Hedera testnet and uses five parts of it.

- Smart contracts: `BackstopVault` on the Hedera EVM holds the collateral, verifies the underwriter agent's signed quote, opens policies and pays claims in HBAR. Vault `0.0.11759401`.
- Oracles: policies settle on the Chainlink HBAR/USD, BTC/USD and ETH/USD feeds deployed on Hedera. The agent's pricing model is built around how those feeds update.
- Hedera Consensus Service: every quote, refusal, payment and settlement is published to topic `0.0.11759412` with `@hashgraph/sdk`, so the agents' reasoning can be audited from the mirror node.
- x402 on Hedera: the buyer agent pays the underwriter 0.05 HBAR per call for its risk feed, using the `exact` scheme on `hedera:testnet`.
- Agent identity: both agents are registered in the ERC-8004 IdentityRegistry on Hedera testnet (agentIds 522 and 521).

Against the track's requirements: an AI agent decides on and executes a DeFi action (the underwriter prices and signs cover, the buyer decides and pays, the vault settles); the README covers setup, architecture and how the agents decide; the video shows a decision being made and acted on. All six "extra points" items are present: live oracle and market data, guardrails, an HCS decision trail, two agents negotiating, x402 payment for data, and ERC-8004 identity.

### Feedback for Hedera (from building this)
- Units cost us the first hour. Contracts see `msg.value` in tinybars (8 decimals) while JSON-RPC takes values in weibars (18 decimals), so every payable call needs a 10^10 conversion. A warning at the top of the EVM quickstart would have saved it.
- Gas pricing punishes generous gas limits, because most of the limit is charged even when less is used. With a 10 HBAR faucet allowance, a few fixed-limit calls used up the budget. Estimating gas for every call fixed it; the docs could say this early.
- HCS from a restricted network was hard. gRPC on port 50211 was blocked where the agents ran, and the SDK's gRPC-web client is not exported for Node, so we had to import it by file path. An official Node option for gRPC-web would help agents that run in sandboxes.
- The mirror node REST API is excellent. A judge or another agent can verify a topic or a contract with one unauthenticated request, and our public dashboard runs on it with no backend of its own.
- x402 worked on the first attempt with `@x402/hedera`. One confusing detail: on HashScan the payer of the transaction is the facilitator, not the agent that signed the transfer.
- The Chainlink feeds on testnet update on a 0.5% deviation, which in quiet markets means every 10 to 25 minutes. This project is built on that lag. A line about it in the docs would help anyone who settles on those feeds.

## Demo video
The picture comes from `video/demo.mjs`: one real-time take of the live testnet dashboard. A team member recorded the voice-over separately and it was laid over the clip. The caption text from the take is covered, so the voice does the explaining. See `video/README.md`.

Checks against the event's video rules, as read on the event's details page:

- Between 2 and 4 minutes (the upload rejects anything else). The video is 3:06.
- At least 720p. The video is 1920x1080.
- Not sped up. Removing waits by cutting is allowed; this take has none removed.
- A person talks. There is no text-to-speech or AI voice-over and no music; the finalist checklist asks for "audio without music".
- Not recorded on a phone, and the introduction is under 20 seconds.
