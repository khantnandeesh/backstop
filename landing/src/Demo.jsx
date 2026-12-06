import { useLayoutEffect, useRef, useState } from "react";
import { ArrowDownRight, ArrowUpRight, Crosshair } from "lucide-react";
import { Badge, Bar, Collapse, Spinner, Stage, Window } from "../kit";
import "./demo.css";

// The hero demo: what the underwriter does with two requests. Adapted from the Stageshow
// `dark-hero` example, which shows a deploy landing in a list.
// Beats: a put request opens at the top of the policy list, Pricing with a spinner, and its
// rate counts up; the pill turns to Covered and the rate settles; a second request opens above
// it, asking for cover that is already winning against the stale feed, and its pill turns to
// Refused. After a hold both rows close the way they opened and reset while closed.
//
// One colour is lit: the teal of the on-chain oracle, once, on the covered policy.
// Real strings: the two requests, their outcomes, and the settled policy below them.

const initial = { open: false, covered: false, bps: 0, snipe: false, refused: false };
const poster = { open: true, covered: true, bps: 27.6, snipe: true, refused: true };

async function script(a) {
  await a.wait(900);
  a.mark("request");
  a.put({ open: true });
  for (const bps of [9.2, 17.5, 22.9]) {
    await a.wait(520);
    a.put({ bps });
  }
  await a.wait(520);
  a.mark("covered");
  a.put({ covered: true, bps: 27.6 });
  await a.wait(1500);
  a.mark("snipe");
  a.put({ snipe: true });
  await a.wait(1500);
  a.mark("refused");
  a.put({ refused: true });
  await a.wait(2400);
  // Both rows leave in one motion; their status goes back where nobody sees it.
  a.put({ open: false, snipe: false });
  await a.wait(700);
  await a.snap({ covered: false, refused: false, bps: 0 });
}

export default function Demo() {
  return (
    <Stage width={760} height={440} compact={{ below: 760, width: 358, height: 440 }} theme="dark" initial={initial} poster={poster} script={script} className="bd">
      {(s, _rect, layout) => (
        <Window url="khantnandeesh.github.io/backstop" className="bd-win" sidebarWidth={168} sidebar={layout === "compact" ? undefined : <Side />}>
          <div className="bd-body">
            <header className="bd-head">
              <div className="bd-title">Policies</div>
              <span className="bd-vault">
                <Bar w={14} h={14} r={4} tone={3} />
                vault 0.0.11759401
              </span>
            </header>
            <div className="bd-list">
              <Collapse open={s.snipe} reveal="drop">
                <Row
                  lead
                  side="put"
                  title="Put 5 HBAR, 10 min"
                  market="HBAR/USD"
                  strike="101% of live"
                  when="Just now"
                  status={
                    <Badge tone="neutral" className={"bd-badge" + (s.refused ? " bd-badge--refused" : "")} icon={<Mark done={s.refused} />}>
                      <Label words={["Pricing", "Refused"]} done={s.refused} />
                    </Badge>
                  }
                  value={s.refused ? "no quote" : ""}
                  tag="Oracle-lag snipe"
                  tagged={s.refused}
                />
              </Collapse>
              <Collapse open={s.open} reveal="drop">
                <Row
                  lead
                  side="put"
                  title="Put 5 HBAR, 90 s"
                  market="HBAR/USD"
                  strike="0.04884"
                  when="Just now"
                  status={
                    <Badge tone={s.covered ? "success" : "neutral"} className="bd-badge" icon={<Mark done={s.covered} />}>
                      <Label words={["Pricing", "Covered"]} done={s.covered} />
                    </Badge>
                  }
                  value={`${s.bps.toFixed(1)} bps`}
                  tag="Collateral locked"
                  tagged={s.covered}
                />
              </Collapse>
              <Row
                side="call"
                title="Call 8 HBAR, 15 min"
                market="BTC/USD"
                strike="43,831"
                when="2h ago"
                status={<Badge tone="neutral" className="bd-badge bd-badge--old" icon={<Mark done />}>Settled</Badge>}
                value="21.8 bps"
                tag="Claim paid"
                tagged
              />
              {[180, 150, 200].map((w, i) => (
                <div key={i} className="bd-row bd-row--filler">
                  <span className="bd-lines">
                    <Bar w={w} h={8} r={4} tone={2} />
                    <Bar w={110} h={7} r={3.5} tone={1} />
                  </span>
                  <Bar w={58} h={18} r={9} tone={1} />
                  <Bar w={40} h={7} r={3.5} tone={1} />
                </div>
              ))}
            </div>
          </div>
        </Window>
      )}
    </Stage>
  );
}

// The status mark: spinner and dot share one 8px cell and crossfade, so the word beside it never moves.
function Mark({ done }) {
  return (
    <span className="bd-mark" data-done={done || undefined}>
      <Spinner size={8} />
      <i className="bd-dot" />
    </span>
  );
}

// The status word. The pill keeps its left edge; the cell eases to the width of the word that is showing.
function Label({ words, done }) {
  const els = useRef([]);
  const [w, setW] = useState([]);
  useLayoutEffect(() => setW(els.current.map((e) => e.offsetWidth)), []);
  const on = done ? 1 : 0;
  const shrink = w.length === 2 && w[on] < w[1 - on];
  return (
    <span className="bd-label" data-shrink={shrink || undefined} style={w.length ? { width: w[on] } : undefined}>
      {words.map((t, i) => (
        <span key={t} ref={(e) => { if (e) els.current[i] = e; }} className="bd-word" data-on={i === on || undefined}>{t}</span>
      ))}
    </span>
  );
}

function Row({ lead, side, title, market, strike, when, status, value, tag, tagged }) {
  const SideIcon = side === "call" ? ArrowUpRight : ArrowDownRight;
  return (
    <div className="bd-row" data-lead={lead || undefined}>
      <span className="bd-lines">
        <span className="bd-msg">
          {title}
          <span className="bd-tag" data-on={tagged || undefined}>{tag}</span>
        </span>
        <span className="bd-meta">
          <span className="bd-meta__item"><SideIcon size={12} strokeWidth={2} />{market}</span>
          <span className="bd-meta__item"><Crosshair size={12} strokeWidth={2} />{strike}</span>
          <span className="bd-when">{when}</span>
        </span>
      </span>
      {status}
      <span className="bd-value">{value}</span>
    </div>
  );
}

function Side() {
  return (
    <nav className="bd-side">
      {[64, 88, 52, 76, 60].map((w, i) => (
        <span key={i} className="bd-nav" data-active={i === 1 || undefined}>
          <Bar w={12} h={12} r={3} tone={i === 1 ? 4 : 2} />
          <Bar w={w} h={6} tone={i === 1 ? 4 : 2} />
        </span>
      ))}
    </nav>
  );
}
