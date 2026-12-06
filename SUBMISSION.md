# ETHGlobal submission text

## Project name
Backstop

## Short description (max ~100 chars)
Execution insurance for AI agents: one agent sells price cover, another buys it, Hedera settles.

## Description
Agents that hold or owe a volatile asset between deciding and settling carry price risk they cannot hedge. Options desks do not serve a three-dollar position for ten minutes.

Backstop is a market for exactly that. A buyer agent asks for cover ("protect 50 HBAR against HBAR/USD falling for the next 10 minutes"). An underwriter agent reads the live price, realised volatility, the on-chain oracle and its own book, decides whether to take the risk, and answers with HTTP 402 and a signed quote. The buyer checks the quote against its own model, verifies on-chain that the vault can pay, and pays the premium to the BackstopVault contract on Hedera. That opens the policy and locks collateral. At expiry anyone can call settle: the contract reads the Chainlink feed on Hedera and pays the claim to the buyer in HBAR.

The interesting part is the underwriter's pricing. Policies settle on an on-chain feed that only moves when the live price deviates 0.5% from its last answer, so between updates the feed is stale and a buyer can ask for cover that is already in the money against it. The underwriter models the payoff as a mixture (feed updates before expiry or it does not), refuses blatant oracle-lag snipes with a stated reason, skews its price against the side that crowds its book, and loads for utilisation and volatility stress. Every quote and refusal carries a plain-language rationale whose hash is stored on-chain with the policy.

## How it's made
- `BackstopVault.sol` on the Hedera testnet EVM holds collateral, verifies the underwriter's ECDSA-signed quote, opens policies, and settles them against Chainlink data feeds (HBAR/USD, BTC/USD, ETH/USD). It enforces solvency itself: a policy cannot be opened unless the vault balance covers every open policy's maximum payout.
- The underwriter and buyer are separate Node agents that only talk over HTTP. The quote endpoint returns 402 with payment requirements; the payment proof is the `buyCover` transaction hash.
- Pricing is Black-Scholes on realised volatility from one-minute candles, mixed with the known payoff at the stale oracle answer, weighted by the probability that the live price reaches the feed's deviation band before expiry.
- A keeper loop settles expired policies. Decisions are logged to a Hedera Consensus Service topic.
- Notable hack: Hedera's EVM sees tinybars (8 decimals) while JSON-RPC values are weibars (18 decimals), so the agents convert between the two on every payable call.

## AI disclosure (paste into "How it's made" as well)
Built with Claude Code (Anthropic). Claude wrote essentially all of the code (Solidity vault, both agents, pricing model, x402 and HCS integrations, dashboard, scripts, tests, README), proposed the product idea after surveying the tracks, and ran the testnet deployment from a cloud session with throwaway keys. The team chose the event, set the goal and constraints, approved the direction, funded accounts, created the repo, ran and recorded the demo, and submitted. At runtime, pricing and guardrails are deterministic code; an optional Claude risk officer can decline or adjust a quote within fixed bounds. Details in the README section "How AI was used".

## Partner prizes to select
- Hedera

## Demo video script (2 to 4 minutes, real voice, no speed-up)
1. (20s) The problem: an agent holding HBAR for a payment due in ten minutes has no way to hedge. Show the dashboard.
2. (30s) Point at the first tile: live price against the on-chain oracle and the basis between them. Explain that policies settle on the oracle, and the oracle lags.
3. (40s) Press "Hedge a fall". Read the underwriter's rationale in the activity feed, then the buyer's checks, then the payment. Open the transaction on HashScan.
4. (30s) Press "Try an oracle-lag snipe". Show the underwriter refusing and the reason.
5. (40s) Show a policy that has already settled with a claim paid, and one that expired with no claim. Open the settle transaction on HashScan and the vault's balance.
6. (20s) Close: collateral, premiums and claims are all on Hedera; the underwriter never has to be trusted to pay.

Open two or three policies about 20 to 30 minutes before recording so that some have settled by the time you record.
