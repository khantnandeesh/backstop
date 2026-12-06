# ETHGlobal submission text

## Project name
Backstop

## Short description (max ~100 chars)
Execution insurance for AI agents: one agent sells price cover, another buys it, Hedera settles.

## Description
Agents that hold or owe a volatile asset between deciding and settling carry price risk they cannot hedge. Options desks do not serve a three-dollar position for ten minutes.

Backstop is a market for exactly that. A buyer agent asks for cover ("protect 50 HBAR against HBAR/USD falling for the next 10 minutes"). An underwriter agent reads the live price, realised volatility, the on-chain oracle and its own book, decides whether to take the risk, and answers with HTTP 402 and a signed quote. The buyer checks the quote against its own model, verifies on-chain that the vault can pay, and pays the premium to the BackstopVault contract on Hedera. That opens the policy and locks collateral. At expiry anyone can call settle: the contract reads the Chainlink feed on Hedera and pays the claim to the buyer in HBAR.

Both agents reason with an LLM inside hard limits. The underwriter's risk officer reviews each proposed price against the desk's recent results and can decline or move the loading within fixed bounds. The buyer's LLM decides whether the cover is worth its price for the task, and reads the underwriter's reasoning when it does. Neither can override a guardrail.

What sets it apart is how it prices the oracle's lag. Policies settle on an on-chain feed that only moves when the live price deviates 0.5% from its last answer, so between updates the feed is stale and a buyer can ask for cover that is already in the money against it. The underwriter models the payoff as a mixture (feed updates before expiry or it does not), refuses blatant oracle-lag snipes with a stated reason, skews its price against the side that crowds its book, and loads for utilisation and volatility stress. Every quote and refusal carries a plain-language rationale. Its hash is stored on-chain with the policy and the full text is published to a Hedera Consensus Service topic.

Before asking for a quote, the buyer agent pays the underwriter 0.05 HBAR over x402 for its risk feed, and both agents hold ERC-8004 identities on Hedera testnet.

## How it's made
- `BackstopVault.sol` on the Hedera testnet EVM holds collateral, verifies the underwriter's ECDSA-signed quote, opens policies, and settles them against Chainlink data feeds (HBAR/USD, BTC/USD, ETH/USD). It enforces solvency itself: a policy cannot be opened unless the vault balance covers every open policy's maximum payout.
- The underwriter and buyer are separate Node agents that only talk over HTTP. The quote endpoint returns 402 with payment requirements; the payment proof is the `buyCover` transaction hash.
- Pricing is Black-Scholes on realised volatility from one-minute candles, mixed with the known payoff at the stale oracle answer, weighted by the probability that the live price reaches the feed's deviation band before expiry.
- A keeper loop settles expired policies. Decisions are logged to a Hedera Consensus Service topic through `@hashgraph/sdk`.
- The underwriter also sells a risk feed over real x402 v2 (`exact` scheme, `hedera:testnet`, HBAR, settled by the x402.org facilitator) using `@x402/hedera`; the buyer agent pays for it before each quote.
- Both agents are registered in the ERC-8004 IdentityRegistry on Hedera testnet (agentIds 522 and 521).
- The LLM judgement layer (`src/brain.mjs`) returns a schema-checked decision and the code clamps it: decline, or a loading change between -0.10 and +0.50. It runs on Claude through the Anthropic SDK or on Gemini; the live testnet runs used Gemini 2.5 Flash on Vertex AI. If the model call fails the agents fall back to the deterministic layers.
- Notable hack: Hedera's EVM sees tinybars (8 decimals) while JSON-RPC values are weibars (18 decimals), so the agents convert between the two on every payable call.

## AI disclosure (paste into "How it's made" as well)
Built with Claude Code (Anthropic). Claude wrote essentially all of the code (Solidity vault, both agents, pricing model, x402 and HCS integrations, dashboard, scripts, tests, README), proposed the product idea after surveying the tracks, and ran the testnet deployment from a cloud session with throwaway keys. The team chose the event, set the goal and constraints, approved the direction, funded accounts, created the repo, supplied the model credentials, directed the dashboard redesign, narrated the demo video and submitted. The video's picture is a real-time take of the live dashboard driven by a script Claude wrote; nothing is sped up and the voice is a team member's. At runtime, pricing and guardrails are deterministic code; an LLM risk officer (Gemini 2.5 Flash in the live runs) can decline or adjust a quote within fixed bounds. Details in the README section "How AI was used".

## Partner prizes to select
- Hedera, for "Smartest DeFi Agent". Do not claim "Most Profitable Agent": it needs revenue from counterparties other than the builder, and both agents here are ours.

## Demo video
The picture comes from `video/demo.mjs`, one real-time take of the live testnet dashboard with the script shown as captions. A team member reads the captions aloud over it; text-to-speech is not allowed by the event rules. See `video/README.md`.
