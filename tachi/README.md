# Backstop on Tachi (EVM on Bitcoin Signet)

The Backstop cover market, ported to Tachi: an underwriter agent sells short-dated BTC/USD price cover to a buyer agent over an HTTP 402 handshake, and the premium, collateral and claim settle in a contract on Tachi's EVM, where gas is paid in signet sats.

## Status

**Not deployed yet.** The code is complete and the agent flow passes an offline test, but nothing is on Tachi Signet until the underwriter account holds sats, and the only source of signet coins needs a person (sign-in and a post on X). After that one step, `npm run all` funds, deploys and runs the trade, and `node status.mjs` prints the addresses and transaction links to paste here.

| | |
| --- | --- |
| Network | Tachi Signet, `tachi-signet-1`, EVM chain id `0x54434849` (1413695561) |
| RPC | `https://rpc-signet.tachibtc.com` (Tachi's own HTTP API, not Ethereum JSON-RPC) |
| Explorer | `https://signet.tachibtcscan.com` |
| Underwriter agent | `0x5De6E5EB41B46B907fb230eC78f6c7E21d08BBD6`, signet L1 address `tb1q3a7rwzan8gnx95dd5tgq9elq0e8j5zdmugxxe5` |
| Buyer agent | `0x5EEAB85075df66c2f5DD088B7A4E7805A084a3CB` |
| Contracts | none yet; `deploy.mjs` writes them to `deployments.json` |

## What is different from the Hedera version

- **No native value in contracts.** On Tachi every balance reads zero inside the EVM and any call that sends value fails, so `msg.value` cannot carry a premium. `contracts/BackstopTachi.sol` is the same vault with the money moved to an ERC-20: `BackstopVaultBTC` pulls the premium with `transferFrom` and pays claims with `transfer`. The settlement token `TestSats` (bBTC, 8 decimals, 1 unit = 1 sat) is a test token minted by the deployer. It is not bridged bitcoin. Real signet sats are only used for gas.
- **Operator-reported price feed.** There is no Chainlink or other oracle on Tachi. `ReportedFeed` has the Chainlink read interface, but one key, the reporter, sets the price. `oracle.mjs` pushes the Coinbase BTC/USD spot price to it. In this demo the reporter is the underwriter's key, so the party that pays claims also reports the settlement price.
- **Transactions go through the Tachi SDK.** An agent is an x-only secp256k1 key. It owns VTXOs, signs with Schnorr, and each EVM transaction spends VTXOs to cover `gasLimit × gasPrice / 1000` sats. One transaction may use at most 1,000,000 gas; the vault deploy uses about 941,000, which is why its stored `Policy` is leaner than on Hedera and it reverts with custom errors.
- **Pricing.** The keeper reports the live price right before it settles, so cover is priced on the live price path (Black-Scholes on realised volatility from `../src/pricing.mjs`), not on feed staleness.

## The flow (`flow.mjs`)

1. The oracle reports the live BTC/USD price to the feed.
2. The buyer agent sends `POST /quote` to the underwriter agent.
3. The underwriter reads the live price, volatility, the feed and the vault's collateral, applies its guardrails and answers `402 Payment Required` with a signed quote.
4. The buyer checks that the signature recovers to the vault's `underwriter`, that the vault's free collateral covers the maximum payout, and that the price is within its own fair-value limit.
5. The buyer pays on-chain: `approve(vault, premium)`, then `buyCover(quote, sig)`. That opens the policy and locks the collateral.
6. The buyer sends `GET /policy/{id}` with the transaction hash in `X-PAYMENT`. The underwriter finds the `CoverBought` event in that receipt and returns the policy receipt.
7. At expiry the keeper reports the price and calls `settle(id)`. The vault pays any claim to the buyer.

## Run it

Node 22 or later, from this directory.

```bash
npm install
npm run compile          # Cancun build into build/
node keys.mjs            # two throwaway keys into .env.tachi (gitignored); prints the address to fund
```

Get signet coins to the underwriter's L1 address that `keys.mjs` prints: open `https://faucet.tachibtc.com/signet`, sign in, and send 20,000 sats or more (6,500 is the minimum). Then:

```bash
node fund.mjs            # L1: coins into a Taurus vault, waits for 1 confirmation (about 10 minutes); Tachi: deposit, float for the buyer
node deploy.mjs          # token, feed, vault; allows the feed; funds collateral and the buyer
node flow.mjs            # one trade: put on 1,000,000 sats for 60 seconds
node flow.mjs call 500000 120    # side, notional in sats, duration in seconds, optional strike as % of live
node oracle.mjs --loop 30        # optional: keep the feed within 0.5% of live
node status.mjs          # addresses and transaction links as Markdown
```

All three steps are safe to re-run; finished steps are recorded in `deployments.json`.

`npm run local` runs the same contracts and agent code on an in-process EVM: a put that pays a claim, a call that expires worthless, a refused snipe, a refused receipt and the contract guards.

## Limits

- Nothing here has run on Tachi Signet yet. Checked against the live network without funds: all three deploys simulate successfully through `evmCall`, `ecrecover` works, the node decodes our signed deposit and EVM transactions, and Bitcoin Core decodes the L1 funding transaction. Not exercised: broadcasting, the deposit and ledger-transfer steps, vault registration, and the on-chain trade itself.
- The cover is collateralised and paid in a test token, not in bitcoin.
- The price feed is reported by the operator. Settlement is only as honest as that key.
- One underwriter key owns the vault and is the only one who can withdraw free collateral.
- The agents decide by quantitative rules; the Hedera version's optional LLM layer is not wired in here.
- The 402 exchange has the x402 shape (payment requirements, then a retry with proof in `X-PAYMENT`), but the payment is a contract call, so it is not wire-compatible with generic x402 clients.
- `settle` uses the feed's latest answer when it is called, not the price at the exact expiry second.
- Not audited. Testnet only.
