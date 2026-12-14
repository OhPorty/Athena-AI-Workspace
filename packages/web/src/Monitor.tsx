// The live view in a conversation's details panel: what the turn is doing right now (reading the prompt, thinking,
// writing, running a tool) and how fast, what the prompt holds, how each model step went, what the computer's
// hardware is doing, and the conversation's totals.

import { useEffect, useRef, useState } from "react";
import type { HardwareReading, SessionMonitor } from "@athena/server";
import { api } from "./api.ts";
import { readRate, writeRate, type Run } from "./run.ts";

const HISTORY = 60;

export function Monitor({ id, run, busy, helper, contextWindow }: { id: string; run: Run; busy: boolean; helper?: { description: string; current?: string }; contextWindow?: number }) {
  const [mon, setMon] = useState<SessionMonitor>();
  const [history, setHistory] = useState<HardwareReading[]>([]);
  const [, tick] = useState(0);

  // Asked for again every 2 s while a turn runs (and as soon as a step ends), every 10 s otherwise.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () =>
      api
        .monitor(id)
        .then((m) => {
          if (!alive) return;
          setMon(m);
          setHistory((h) => (h.at(-1)?.at === m.hardware.at ? h : [...h, m.hardware].slice(-HISTORY)));
        })
        .catch(() => undefined)
        .finally(() => {
          if (alive) timer = setTimeout(poll, busy ? 2000 : 10_000);
        });
    poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [id, busy, run.last]);

  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(t);
  }, [busy]);

  const now = Date.now();
  const totals = mon?.rounds.totals;
  const last = run.last ?? lastFromRounds(mon);
  const live = busy ? writeRate(run, now) : undefined;
  const writing = live?.perSec ?? (last?.output && last.outputMs ? (last.output / last.outputMs) * 1000 : totals?.outputPerSec);
  const reading = (busy ? readRate(run) : undefined) ?? (last?.input && last.promptMs ? ((last.input - (last.cached ?? 0)) / last.promptMs) * 1000 : totals?.readPerSec);
  const firstMs = last?.firstMs ?? totals?.firstMs;
  const cachedPct = last?.input ? Math.round(((last.cached ?? 0) / last.input) * 100) : undefined;

  return (
    <>
      <section className="section live">
        <h3>
          Live{busy && <span className="live-dot" aria-hidden />}
        </h3>
        <div className="live-body">
          <Status run={run} busy={busy} now={now} helper={helper} />
          <div className="tiles">
            <Tile label="Writing" value={rate(writing)} unit="tok/s" approx={live?.estimated} />
            <Tile label="Reading" value={rate(reading)} unit="tok/s" />
            <Tile label="First token" value={firstMs === undefined ? undefined : (firstMs / 1000).toFixed(firstMs < 10_000 ? 1 : 0)} unit="s" />
            <Tile label="From cache" value={cachedPct === undefined ? undefined : String(cachedPct)} unit="%" />
          </div>
          {run.prompt && contextWindow ? <PromptBar prompt={run.prompt} window={contextWindow} /> : null}
          {mon && <Steps rounds={mon.rounds.recent} />}
        </div>
      </section>
      {mon && <Computer history={history} />}
      {totals && totals.rounds > 0 && (
        <section className="section">
          <h3>This conversation</h3>
          <dl>
            <dt>Model steps</dt>
            <dd>{totals.rounds.toLocaleString()}</dd>
            {totals.input > 0 && (
              <>
                <dt>Read</dt>
                <dd>
                  {tokens(totals.input)} tokens<span className="muted"> · {Math.round((totals.cached / totals.input) * 100)}% from cache</span>
                </dd>
              </>
            )}
            {totals.output > 0 && (
              <>
                <dt>Written</dt>
                <dd>{tokens(totals.output)} tokens</dd>
              </>
            )}
            {totals.outputPerSec !== undefined && (
              <>
                <dt>Writing</dt>
                <dd>{rate(totals.outputPerSec)} tok/s on average</dd>
              </>
            )}
            {totals.readPerSec !== undefined && (
              <>
                <dt>Reading</dt>
                <dd>{rate(totals.readPerSec)} tok/s on average</dd>
              </>
            )}
            <dt>Model time</dt>
            <dd>{duration(totals.totalMs)}</dd>
          </dl>
        </section>
      )}
    </>
  );
}

function Status({ run, busy, now, helper }: { run: Run; busy: boolean; now: number; helper?: { description: string; current?: string } }) {
  const since = duration(now - run.at);
  const step = run.steps ? `Step ${run.steps}` : "";
  let label: string;
  let sub = "";
  let bar: number | undefined;
  if (!busy) {
    label = "Idle";
    const l = run.last;
    if (l?.input) sub = `Last step read ${tokens(l.input)} tokens${l.cached ? ` (${tokens(l.cached)} from cache)` : ""}${l.output !== undefined ? ` and wrote ${tokens(l.output)}` : ""}.`;
  } else
    switch (run.phase) {
      case "waiting":
        label = "Waiting for the model";
        sub = [step, run.prompt ? `about ${tokens(run.prompt.tokens + run.prompt.toolTokens)} tokens sent` : ""].filter(Boolean).join(" · ");
        break;
      case "reading": {
        const p = run.reading!;
        label = "Reading the prompt";
        bar = p.total ? (p.processed / p.total) * 100 : undefined;
        const r = readRate(run);
        sub = [`${tokens(p.processed)} of ${tokens(p.total)}`, p.cached ? `${tokens(p.cached)} from cache` : "", r ? `${rate(r)} tok/s` : ""].filter(Boolean).join(" · ");
        break;
      }
      case "thinking":
      case "writing": {
        label = run.phase === "thinking" ? "Thinking" : "Writing";
        const w = writeRate(run, now);
        const n = run.written?.tokens ?? (run.chars ? Math.round(run.chars / 4) : 0);
        sub = [step, n ? `${run.written ? "" : "about "}${n.toLocaleString()} tokens` : "", w ? `${w.estimated ? "about " : ""}${rate(w.perSec)} tok/s` : ""].filter(Boolean).join(" · ");
        break;
      }
      case "tool":
        label = `Running ${run.tool ?? "a tool"}`;
        sub = step;
        break;
      default:
        label = "Working";
        sub = step;
    }
  return (
    <div className="live-status" aria-live="polite">
      <div className="live-phase">
        <strong>{label}</strong>
        {busy && <span className="muted">{since}</span>}
      </div>
      {bar !== undefined && (
        <div className="meter" role="progressbar" aria-valuenow={Math.round(bar)} aria-valuemin={0} aria-valuemax={100}>
          <div style={{ width: `${bar}%` }} />
        </div>
      )}
      {sub && <div className="live-sub">{sub}</div>}
      {busy && helper && <div className="live-sub">Helper: {helper.description}{helper.current ? ` · ${helper.current}` : ""}</div>}
    </div>
  );
}

function Tile({ label, value, unit, approx }: { label: string; value?: string; unit: string; approx?: boolean }) {
  return (
    <div className="tile">
      <div className="tile-value">
        {value === undefined ? <span className="muted">–</span> : <>{approx ? "≈" : ""}{value}<span className="tile-unit">{unit}</span></>}
      </div>
      <div className="tile-label">{label}</div>
    </div>
  );
}

/** What the step's prompt holds, as part of the context window (Athena's estimate). */
function PromptBar({ prompt, window }: { prompt: NonNullable<Run["prompt"]>; window: number }) {
  const parts = [
    { key: "instructions", label: "Instructions", tokens: prompt.systemTokens },
    { key: "conversation", label: "Conversation", tokens: Math.max(0, prompt.tokens - prompt.systemTokens) },
    { key: "tools", label: "Tools", tokens: prompt.toolTokens },
  ];
  const used = parts.reduce((n, p) => n + p.tokens, 0);
  return (
    <div className="prompt-bar">
      <div className="mini-head">
        <span>Prompt</span>
        <span className="muted">
          {tokens(used)} of {tokens(window)}
        </span>
      </div>
      <div className="stack" role="img" aria-label={parts.map((p) => `${p.label} ${tokens(p.tokens)}`).join(", ")}>
        {parts.map((p) => (p.tokens ? <div key={p.key} className={`seg ${p.key}`} style={{ width: `${Math.min(100, (p.tokens / window) * 100)}%` }} title={`${p.label}: ${tokens(p.tokens)} tokens`} /> : null))}
      </div>
      <ul className="legend">
        {parts.map((p) => (
          <li key={p.key}>
            <span className={`swatch ${p.key}`} />
            {p.label} <span className="muted">{tokens(p.tokens)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Writing speed of the latest model steps, one bar each. */
function Steps({ rounds }: { rounds: SessionMonitor["rounds"]["recent"] }) {
  const timed = rounds.filter((r) => r.output && r.outputMs);
  if (timed.length < 2) return null;
  const speeds = timed.map((r) => (r.output! / r.outputMs!) * 1000);
  const max = Math.max(...speeds);
  return (
    <div className="step-chart">
      <div className="mini-head">
        <span>Writing speed by step</span>
        <span className="muted">up to {rate(max)} tok/s</span>
      </div>
      <div className="bars">
        {timed.map((r, i) => (
          <div
            key={`${r.turn}.${r.round}`}
            className="bar-hit"
            title={`Turn ${r.turn}, step ${r.round}: wrote ${tokens(r.output!)} tokens at ${rate(speeds[i]!)} tok/s${r.input ? `, read ${tokens(r.input)}${r.cached ? ` (${Math.round((r.cached / r.input) * 100)}% from cache)` : ""}` : ""}${r.firstMs ? `, first token after ${(r.firstMs / 1000).toFixed(1)} s` : ""}`}
          >
            <div className="bar" style={{ height: `${Math.max(4, (speeds[i]! / max) * 100)}%` }} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** The hardware of the computer Athena runs on. */
function Computer({ history }: { history: HardwareReading[] }) {
  const h = history.at(-1);
  if (!h) return null;
  return (
    <section className="section">
      <h3>This computer</h3>
      <div className="hw">
        {h.gpus.map((g, i) => (
          <div key={i} className="hw-device">
            <div className="hw-name">{g.name}</div>
            {g.load !== undefined && <Gauge label="GPU" pct={g.load} text={`${g.load}%`} />}
            {g.memoryUsedMb !== undefined && g.memoryTotalMb ? <Gauge label="VRAM" pct={(g.memoryUsedMb / g.memoryTotalMb) * 100} text={`${gb(g.memoryUsedMb)} / ${gb(g.memoryTotalMb)} GB`} /> : null}
            <div className="hw-facts muted">
              {[g.temperatureC !== undefined ? `${g.temperatureC} °C` : "", g.powerW !== undefined ? `${Math.round(g.powerW)} W${g.powerLimitW ? ` of ${Math.round(g.powerLimitW)}` : ""}` : "", g.clockMhz ? `${g.clockMhz} MHz` : "", g.fanPct !== undefined ? `fan ${g.fanPct}%` : ""]
                .filter(Boolean)
                .join(" · ")}
            </div>
            {history.length >= 10 && <Spark values={history.map((x) => x.gpus[i]?.load ?? 0)} label={`GPU load, last ${history.length} readings`} />}
          </div>
        ))}
        <div className="hw-device">
          <div className="hw-name">Processor and memory</div>
          {h.cpuLoad !== undefined && <Gauge label="CPU" pct={h.cpuLoad} text={`${h.cpuLoad}% of ${h.cpuCount}`} />}
          <Gauge label="RAM" pct={(h.memoryUsedMb / h.memoryTotalMb) * 100} text={`${gb(h.memoryUsedMb)} / ${gb(h.memoryTotalMb)} GB`} />
        </div>
      </div>
    </section>
  );
}

function Gauge({ label, pct, text }: { label: string; pct: number; text: string }) {
  return (
    <div className="gauge">
      <span className="gauge-label">{label}</span>
      <div className="meter">
        <div style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
      </div>
      <span className="gauge-text">{text}</span>
    </div>
  );
}

/** A small line of percentages (0–100), oldest first, newest at the right. */
function Spark({ values, label }: { values: number[]; label: string }) {
  const w = 100;
  const hgt = 24;
  const step = w / Math.max(1, HISTORY - 1);
  const x0 = w - (values.length - 1) * step;
  const pts = values.map((v, i) => `${(x0 + i * step).toFixed(2)},${(hgt - 1 - (Math.max(0, Math.min(100, v)) / 100) * (hgt - 2)).toFixed(2)}`).join(" ");
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${hgt}`} preserveAspectRatio="none" role="img" aria-label={label}>
      <title>{`${label}: now ${values.at(-1)}%`}</title>
      <polyline points={pts} fill="none" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function lastFromRounds(mon?: SessionMonitor) {
  const r = mon?.rounds.recent.at(-1);
  return r && { input: r.input, cached: r.cached, output: r.output, promptMs: r.promptMs, outputMs: r.outputMs, firstMs: r.firstMs };
}

function tokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 2 : 1)}M`;
}

function rate(n?: number): string | undefined {
  if (n === undefined || !Number.isFinite(n)) return undefined;
  return n < 100 ? n.toFixed(1) : Math.round(n).toLocaleString();
}

function gb(mb: number): string {
  return (mb / 1024).toFixed(1);
}

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
