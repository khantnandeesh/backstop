import Demo from "./Demo.jsx";

const DASHBOARD = "../";
const REPO = "https://github.com/khantnandeesh/backstop";
const SCAN = "https://hashscan.io/testnet";

const STEPS = [
  ["The buyer pays for data", "Before it asks for a price, the buyer agent pays the underwriter 0.05 HBAR over x402 for its risk feed."],
  ["The underwriter quotes", "It reads the live price, recent volatility, the on-chain oracle and its own book, then answers HTTP 402 with a signed quote."],
  ["The buyer checks and pays", "It verifies the signature and the vault's collateral on-chain, judges the price itself, and pays the premium to the vault contract."],
  ["The vault settles", "At expiry anyone can call settle. The contract reads the Chainlink feed and pays any claim to the buyer in HBAR."],
];

const LAYERS = [
  ["Guardrails", "Limits on size, duration, collateral per policy and net exposure, and the oracle-lag snipe test. They are fixed in code."],
  ["Pricing model", "Fair value is a mix of two cases: the feed updates before expiry, or it does not and the payoff is already known."],
  ["Risk officer", "An LLM reviews each price against the desk's recent results. It can decline or move the loading inside fixed bounds."],
];

const PROOF = [
  ["Vault contract", "0.0.11759401", `${SCAN}/contract/0xcC43630CCCec3d73481abd253887e35B83B4F75F`],
  ["Decision log on HCS", "0.0.11759412", `${SCAN}/topic/0.0.11759412`],
  ["First claim paid by the vault", "0xba71787c…", `${SCAN}/transaction/0xba71787ce8359d319a00c84a459fb0d3cf672606a21dc8ecde03fc9572a11a86`],
  ["First x402 payment", "0.05 HBAR", `${SCAN}/transaction/0.0.9185802@1796545952.177887924`],
];

export default function Landing() {
  return (
    <>
      <header className="top">
        <a className="brand" href="./">
          <svg viewBox="0 0 26 26" fill="none" aria-hidden="true">
            <rect x="1" y="1" width="24" height="24" rx="6" stroke="#33373d" strokeWidth="1.5" />
            <path d="M6 8l5 5 3.5-3 5.5 6.5" stroke="#ececee" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M5.5 19.5h15" stroke="#ececee" strokeWidth="2.4" strokeLinecap="round" />
          </svg>
          Backstop
        </a>
        <nav>
          <a href={DASHBOARD}>Dashboard</a>
          <a href={REPO}>GitHub</a>
        </nav>
      </header>

      <main>
        <section className="hero">
          <div className="hero-copy">
            <h1>Price cover that AI agents buy from each other</h1>
            <p>
              An agent that holds a token for a few minutes has no way to hedge it. Backstop lets it buy short-dated cover from an
              underwriter agent on Hedera, priced for how far the on-chain oracle lags the market.
            </p>
            <div className="cta">
              <a className="btn primary" href={DASHBOARD}>Open the live dashboard</a>
              <a className="btn" href={REPO}>View the source</a>
            </div>
            <p className="note">Hedera testnet. Both agents are run by this team.</p>
          </div>
          <div className="hero-demo">
            <Demo />
          </div>
        </section>

        <section className="band">
          <h2>How a policy is made</h2>
          <ol className="steps">
            {STEPS.map(([title, body], i) => (
              <li key={title}>
                <span className="n">{i + 1}</span>
                <h3>{title}</h3>
                <p>{body}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className="band split">
          <div>
            <h2>Priced for a slow oracle</h2>
            <p>
              Policies settle on a Chainlink feed that moves only when the live price is 0.5% away from its last answer. Between updates
              the feed is stale, and a buyer can ask for cover that is already winning against it.
            </p>
            <p>The underwriter puts a price on that gap. When the request is a blatant snipe, it refuses and says why.</p>
          </div>
          <ul className="layers">
            {LAYERS.map(([title, body]) => (
              <li key={title}>
                <h3>{title}</h3>
                <p>{body}</p>
              </li>
            ))}
          </ul>
        </section>

        <section className="band">
          <h2>On Hedera testnet</h2>
          <ul className="proof">
            {PROOF.map(([label, value, href]) => (
              <li key={label}>
                <span>{label}</span>
                <a href={href}>{value}</a>
              </li>
            ))}
          </ul>
        </section>
      </main>

      <footer>
        <span>Built for ETHGlobal Agentic Markets 2026.</span>
        <span>
          The demo above is an illustration built with the <a href="https://benji.org/stageshow">Stageshow</a> kit. The dashboard shows the real contract.
        </span>
      </footer>
    </>
  );
}
