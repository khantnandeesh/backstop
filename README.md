# Backstop

**Execution insurance for AI agents.** A market where one agent sells short-dated price cover and another agent buys it, with premiums, collateral and claims all settled on Hedera.

Built for ETHGlobal Agentic Markets 2026.

![Backstop dashboard on Hedera testnet: live price against the on-chain oracle, two settled policies with claims paid, and the agents' activity feed](docs/dashboard.png)

## Live on Hedera testnet

| | |
| --- | --- |
| Vault contract | [`0xcC43630CCCec3d73481abd253887e35B83B4F75F`](https://hashscan.io/testnet/contract/0xcC43630CCCec3d73481abd253887e35B83B4F75F) |
| Underwriter agent | [`0.0.11759393`](https://hashscan.io/testnet/account/0.0.11759393) |
| Buyer agent | [`0.0.11759409`](https://hashscan.io/testnet/account/0.0.11759409) |
| Agent identities (ERC-8004 IdentityRegistry `0x8004A818…BD9e`) | underwriter agentId [522](https://hashscan.io/testnet/transaction/0x563d0a4314c8222189629d70bf9fb16c9fbf06326246992c7c3034b80ad6a6e6), buyer agentId [521](https://hashscan.io/testnet/transaction/0xc0f179e64535028b86424411e56ce2ba2e2e56ccb3626d4d3061325debd18e75); cards in [`agents/`](agents) |
| Decision log (HCS topic) | [`0.0.11759412`](https://hashscan.io/testnet/topic/0.0.11759412) |
| First policy opened | [`0x05d438dd…`](https://hashscan.io/testnet/transaction/0x05d438dd0ce35ea63d4fd326ecd3988f23fcff2d4eca5d9b7a0b32e0db6bfb21) |
| First claim paid by the vault | [`0xba71787c…`](https://hashscan.io/testnet/transaction/0xba71787ce8359d319a00c84a459fb0d3cf672606a21dc8ecde03fc9572a11a86) |
| First x402 payment (risk feed, 0.05 HBAR) | [`0.0.9185802@1796545952.177887924`](https://hashscan.io/testnet/transaction/0.0.9185802@1796545952.177887924). Account `0.0.9185802` is the x402.org facilitator, which submits and pays the fee for the transfer the buyer signed. |
| First policy priced with the LLM risk officer | [#2, bought `0x6e417cc2…`](https://hashscan.io/testnet/transaction/0x6e417cc29fc8781641adbf274a88a9a4d6889a8b33b97be9b07e01b28f5b629e), [settled `0xa91fd492…`](https://hashscan.io/testnet/transaction/0xa91fd492d29cf63299a604b52692c164fa16f06342c1c7a58749ab744ca2ae67) |

### Check it yourself

The agents' decision log is public. This prints it straight from the Hedera mirror node:

```bash
curl -s "https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11759412/messages?limit=25" \
  | python3 -c "import json,sys,base64; [print(m['sequence_number'], base64.b64decode(m['message']).decode()) for m in json.load(sys.stdin)['messages']]"
```

Three entries from it, unedited:

> **underwriter, quote:** QUOTE put 5 on HBAR/USD, 300s, strike 0.0488550: live 0.0488550 vs on-chain oracle 0.0487330 (basis 25.0 bps); vol 107.5% (calm); P(oracle updates before expiry) 47.7%; fair 19.4 bps; loading x1.17 (margin 15.0%, skew 0.3%, utilisation 2.0%, stress 0.0%); premium 0.0114 (22.8 bps), max payout 0.50.
>
> **keeper, settle:** Policy #0 settled at oracle price 0.0487330 vs strike 0.0488550: claim of 0.0125 paid to the buyer by the vault.
>
> **underwriter, decline:** DECLINE put 5 on HBAR/USD: oracle-lag snipe: on-chain feed is 38.4 bps away from live and this cover is already 138.7 bps in the money against it

The first two show the desk losing a little on its first policy: it charged 0.0114 for cover that was already 25 bps in the money against a stale feed, the feed did not update, and it paid 0.0125. That outcome is the kind of history the LLM risk officer is given.

And it used it. This is the quote for policy #2 (sequence 24 in the topic), the first one made with the judgement layer on. The risk officer was Gemini 2.5 Flash:

> **underwriter, quote:** QUOTE put 5 on HBAR/USD, 120s, strike 0.0488400: live 0.0488400 vs on-chain oracle 0.0487035 (basis 28.0 bps); vol 97.4% (calm); P(oracle updates before expiry) 24.9%; fair 22.9 bps; loading x1.21 (margin 15.0%, skew 0.3%, utilisation 0.3%, stress 0.0%, risk officer +5.0%); premium 0.0138 (27.6 bps), max payout 0.50. Risk officer: The oracle is significantly stale at 577 seconds and currently shows a price 28 basis points below the strike. If the oracle remains stale for the short 120-second duration, this put would be immediately in the money for the buyer. While the model accounts for this with a 1.155 proposed loading, the recent HBAR/USD put payout of 1.05x premium earned suggests this kind of risk is slightly underpriced, warranting an additional 0.05 adjustment.

The buyer agent's own model put fair value at 20.2 bps with a limit of 36.4 bps. Its LLM read the underwriter's reasoning, judged the cover worth 27.6 bps, and paid. The feed stayed stale and the vault paid a claim of 0.0140 against the 0.0138 premium: the extra loading was right in direction and still too small.

## Hedera "Smartest DeFi Agent": requirement by requirement

| Requirement or bonus | Status | Evidence |
| --- | --- | --- |
| Agent decides and executes a DeFi action on Hedera | Done | Underwriter prices and signs cover; buyer pays the premium; vault settles and pays the claim. Transactions above. |
| README covers setup, architecture and how it decides | Done | "Run it", "Architecture", "How the agents decide" |
| Reacts to live data | Done | Coinbase spot and one-minute candles, Chainlink feed on Hedera, read on every quote |
| Guardrails | Done | Off-chain limits in `src/underwriter.mjs`; on-chain solvency check in `buyCover` |
| HCS audit trail | Done | Topic `0.0.11759412`, every quote, refusal, payment and settlement |
| More than one agent | Done | Underwriter, buyer and keeper; the first two negotiate over HTTP |
| Agent pays for its own data over x402 | Done | Buyer pays 0.05 HBAR per risk-feed call, settled by the x402.org facilitator |
| Agent identity (ERC-8004) | Done | agentIds 522 and 521, cards in `agents/` |
| LLM reasoning in the decision | Done | Both agents; first live policy is #2 (quote above, HCS sequence 24). `src/brain.mjs` |
| Independent counterparties | Not built | Both agents are run by this team. This shows the mechanism, not demand. |
| Mainnet | Not built | Testnet only |



## The problem

An agent that holds or owes a volatile asset between "decide" and "settle" carries price risk it cannot get rid of. A treasury agent holding HBAR for a USD-denominated invoice due in ten minutes, or an agent that has promised to deliver a token it has not bought yet, can only hope the price holds. Humans hedge that with options desks. Agents have nothing that works at their size (a few dollars) and their time scale (minutes).

## What Backstop does

Two autonomous agents trade a price-lock policy:

1. The **buyer agent** has a task ("protect 50 HBAR against HBAR/USD falling for the next 10 minutes"). It asks the underwriter for a quote over HTTP.
2. The **underwriter agent** reads the live price, recent volatility, the on-chain oracle and the vault's book, decides whether to take the risk and at what price, and answers `402 Payment Required` with a signed quote.
3. The buyer checks the offer against its own model, verifies on-chain that the quote was signed by the vault's underwriter key and that the vault holds enough free collateral to pay, then pays the premium by calling `buyCover` on the vault. That transaction opens the policy and locks the collateral.
   Before asking for a quote, the buyer also buys the underwriter's **risk feed** (basis, volatility, indicative rates) for 0.05 HBAR over x402 on Hedera.
4. At expiry a **keeper** calls `settle`. The contract reads the Chainlink feed on Hedera and pays the claim to the buyer straight from the vault. No one can withhold a payout, and anyone can call `settle`.

Cover is sold on HBAR/USD, BTC/USD and ETH/USD (the Chainlink feeds live on Hedera testnet), collateralised and paid in HBAR.

## What makes the underwriter smart

Policies settle on an on-chain feed that only updates when the live price moves 0.5% away from its last answer. Between updates the feed is stale, and a buyer can ask for cover that is already in the money against it. A naive insurer gets drained by this. The underwriter prices it explicitly:

- **Oracle-aware fair value.** The payoff is a mixture of two cases: the feed does not update before expiry (the payoff is already known from the stale answer), or it does (the payoff follows the live price, valued with Black-Scholes on realised volatility). The weight is the probability that the live price reaches the feed's deviation band before expiry. See `src/pricing.mjs`.
- **Snipe refusal.** If the requested cover is already deep in the money against the stale feed, the underwriter declines and says why.
- **Book-aware loading.** The price is skewed against the side that increases the vault's net exposure and discounted for the side that offsets it. It rises with collateral utilisation and in a volatility-stress regime.
- **Hard guardrails.** Caps on notional, on the share of free collateral one policy can lock, and on net exposure per market. The contract enforces solvency independently: `buyCover` reverts unless the vault balance covers every open policy's maximum payout.

The buyer is not a pushover either: it recomputes fair value from its own market snapshot and walks away from quotes above its limit, quotes signed by the wrong key, or a vault that could not pay.

Every decision is written as a plain-language rationale. Its hash goes on-chain with the policy (`rationale` in `CoverBought`), and the full text is published to a Hedera Consensus Service topic.

## How the agents decide

Each agent decides in three layers, and a later layer can never undo an earlier one.

1. **Hard guardrails (code).** Limits on notional, duration, collateral share per policy, net exposure per market, and the oracle-lag snipe test. A request that fails one is declined with the reason. The buyer's equivalents are the signer check, the vault solvency check and a hard price limit.
2. **Pricing model (code).** The oracle-aware fair value and the book-aware loading described above. This produces a proposed premium.
3. **Judgement (LLM, optional).** With `ANTHROPIC_API_KEY` set (Claude, through the official SDK), or with Gemini through either `GEMINI_API_KEY` or a Vertex AI service account (`GOOGLE_APPLICATION_CREDENTIALS`), an LLM risk officer reviews the proposal with the full situation: the request, both prices and the basis between them, both volatility windows, the book, and how the desk's last eight settled policies turned out (premium earned against claim paid). It can decline, or move the loading by between -0.10 and +0.50; the code clamps anything outside that range. Its reasoning is appended to the rationale and sent to the buyer. The buyer has the same layer: inside its hard price limit, an LLM decides whether the cover is worth buying for the task at hand, and it reads the underwriter's reasoning when it does. See `src/brain.mjs`.

Without an API key the agents run on layers 1 and 2 alone, and the rationale text is generated from the numbers. If the model call fails or is refused, the agent logs that and falls back to the same two layers.

## Architecture

```
buyer agent ──POST /quote──▶ underwriter agent ──reads──▶ Coinbase spot + 1m candles (live price, vol)
     ▲   ◀── 402 + signed quote ──┘        └──reads──▶ Chainlink feed on Hedera (oracle of record)
     │
     └── buyCover(quote, sig) + premium ──▶ BackstopVault (Hedera EVM) ◀── settle(id) ── keeper
                                                │  locks collateral, pays claims in HBAR
                                                └── latestRoundData() ──▶ Chainlink feed
```

| Piece | File |
| --- | --- |
| Vault contract (collateral, policies, settlement) | `contracts/BackstopVault.sol` |
| Underwriter decision logic and guardrails | `src/underwriter.mjs` |
| Pricing model | `src/pricing.mjs` |
| Buyer agent | `src/buyer.mjs` |
| Quote API (402 handshake), keeper, dashboard API | `src/server.mjs` |
| x402 risk feed (seller route and buyer client) | `src/x402.mjs` |
| LLM judgement layer for both agents | `src/brain.mjs` |
| HCS audit trail | `src/audit.mjs` |
| Dashboard | `web/index.html` |
| Demo video recorder (drives the real dashboard) | `video/` |

`tachi/` is a separate, unfinished port of the same market to Tachi (an EVM on Bitcoin Signet). It passes an offline test and has never been deployed, so it is not part of this submission.

## Run it

Requires Node 20+.

```bash
npm install
npm run compile
npm run keys        # writes two throwaway testnet keys to .env and prints the address to fund
```

Fund the printed underwriter address with testnet HBAR from https://portal.hedera.com/faucet, then:

```bash
npm run deploy      # deploys the vault, allows the feeds, seeds collateral, funds the buyer agent
node scripts/hcs.mjs  # optional: creates the HCS audit topic
npm start           # underwriter + keeper + dashboard on http://localhost:4020
```

Open the dashboard and press "Run buyer agent", or run the buyer as its own process:

```bash
npm run buyer -- HBAR/USD put 5 600
```

Arguments are market, side (`put` covers a fall, `call` covers a rise), notional in HBAR, duration in seconds, and optionally the strike as a percentage of the live price. Passing `101` for a put asks for cover that is already in the money and shows the underwriter refusing an oracle-lag snipe.

Set `HCS_WEB=1` in `.env` if your network blocks gRPC on port 50211; the audit trail then uses the gRPC-web proxies.

A local chain with a mock feed is available for development: `node scripts/local.mjs`, then run the other commands with `DOTENV_CONFIG_PATH=.env.local`.

## How AI was used

This project was built with Claude Code (Anthropic) during the event; every commit carries a `Co-Authored-By` trailer.

- **Written by Claude:** essentially all code in this repository. That is the Solidity vault, both agents, the pricing model, the x402 and HCS integrations, the dashboard, the scripts, the tests and this README. Claude also proposed the product idea after surveying the tracks and other public entries, and ran the testnet deployment and transactions from a cloud session using throwaway testnet keys.
- **Done by the team:** chose the hackathon and set the goal and constraints, approved the direction, funded the testnet accounts, created the repository, supplied the model credentials, directed the dashboard redesign, narrated the demo video, and submitted.
- **The demo video:** the picture is one real-time take of the live dashboard, driven by a script Claude wrote (`video/demo.mjs`) using the recorder from [claude-walkthrough-video](https://github.com/Hamza-Akhtar008/claude-walkthrough-video) (MIT). Nothing is sped up. The voice is a team member's.
- **The dashboard:** written by Claude, then reworked following the [unslop](https://github.com/heydamir/unslop) skill by Damir Sokolovsky (CC BY 4.0).
- **At runtime:** pricing and guardrails are deterministic code. The optional LLM risk officer (Claude or Gemini; the live runs used Gemini 2.5 Flash) may decline a quote or move the loading within -0.10 to +0.50 and cannot lift a guardrail.

All commits are from 6 December 2026. Nothing in this repository existed before the event.

## Limits of this prototype

- One underwriter key and one vault owner. Anyone can deposit collateral, but only the owner can withdraw, so this is a single-underwriter desk and not yet a shared liquidity pool.
- Policies #0 and #1 were made by the agents running on guardrails and the pricing model only. From policy #2 on, the LLM judgement layer was live, on Gemini 2.5 Flash. The Claude path uses the same prompts and bounds but has only been exercised against a stub of the Messages API.
- Both agents are run by this team, so the trades show the mechanism working and say nothing about demand. On the first three policies the desk paid out slightly more than it earned (0.0428 against 0.0426 HBAR).
- Two payment paths exist. The risk feed (`GET /risk/:symbol`) is genuine x402 v2 (`exact` scheme on `hedera:testnet`, settled in HBAR through the x402.org facilitator). The quote endpoint borrows the same shape (a `402` with payment requirements, then a retry with proof in `X-PAYMENT`), but its payment is the `buyCover` contract call, so that endpoint is not wire-compatible with generic x402 clients.
- Settlement uses the feed's latest answer at the time `settle` is called, not the exact answer at the expiry second.
- Not audited. Testnet only.
