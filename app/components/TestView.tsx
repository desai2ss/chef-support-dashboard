"use client";

// Test tab — one site, daily grain. Utilization comes from /api/metrics
// (same numbers as the Metrics tab); pstops come from /api/pstops, both
// backed by the nightly BigQuery rollup.

import { useEffect, useMemo, useState } from "react";
import { SITES } from "@/lib/sites-config";
import { ROBOTS } from "@/lib/fleet-config";
import {
  KpiCard,
  LineChart,
  formatBucket,
  type RollupRow,
} from "./MetricsView";

type PstopsResponse = {
  ok?: boolean;
  totalPstops: number;
  sessions: number;
  perDay: { date: string; pstops: number; sessions: number }[];
  topModules: { sn: number; nickname: string; spare: boolean; pstops: number }[];
  topIngredients: { ingredient: string; pstops: number }[];
  error?: string;
};

const METRIC_SITES = SITES.filter((s) => !s.excludeFromMetrics).map((s) => s.name);

function fmtDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function addDays(d: Date, n: number): Date {
  const out = new Date(d);
  out.setDate(out.getDate() + n);
  return out;
}

// Day abbreviations used in the weekly Slack post (getDay() index).
const SLACK_DAY = ["Su", "M", "T", "W", "Th", "F", "Sa"];

// Turn a list of days into "M-W/F" style text. `order` is the full list of
// days in sequence (e.g. every scheduled day in the range); days next to
// each other in `order` form a run. Runs of 3+ use a dash, shorter runs
// are joined with "/".
function slackDays(days: string[], order: string[]): string {
  const idx = days.map((d) => order.indexOf(d)).sort((a, b) => a - b);
  const label = (i: number) =>
    SLACK_DAY[new Date(order[i] + "T00:00:00").getDay()];
  const parts: string[] = [];
  let start = 0;
  for (let k = 1; k <= idx.length; k++) {
    if (k < idx.length && idx[k] === idx[k - 1] + 1) continue;
    const run = idx.slice(start, k);
    if (run.length >= 3) {
      parts.push(`${label(run[0])}-${label(run[run.length - 1])}`);
    } else {
      parts.push(...run.map(label));
    }
    start = k;
  }
  return parts.join("/");
}

function shortDate(ymd: string): string {
  const [, m, d] = ymd.split("-");
  return `${Number(m)}/${Number(d)}`;
}

export default function TestView() {
  const today = useMemo(() => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  }, []);
  const [from, setFrom] = useState<string>(fmtDate(addDays(today, -7)));
  const [to, setTo] = useState<string>(fmtDate(today));
  const [site, setSite] = useState<string>(METRIC_SITES[0] ?? "");

  const [utilRows, setUtilRows] = useState<RollupRow[]>([]);
  const [pstops, setPstops] = useState<PstopsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!site || from > to) return;
    let alive = true;
    setLoading(true);
    setError(null);
    const qs = new URLSearchParams({ from, to, site });
    const metricsQs = new URLSearchParams({ from, to, site, grain: "day" });
    Promise.all([
      fetch(`/api/metrics?${metricsQs.toString()}`, { cache: "no-store" }).then((r) => r.json()),
      fetch(`/api/pstops?${qs.toString()}`, { cache: "no-store" }).then((r) => r.json()),
    ])
      .then(([m, p]) => {
        if (!alive) return;
        if (!m.ok) throw new Error(m.error ?? "Metrics request failed");
        if (!p.ok) throw new Error(p.error ?? "Pstops request failed");
        setUtilRows(m.rows ?? []);
        setPstops(p);
      })
      .catch((e) => {
        if (!alive) return;
        setError(String(e?.message ?? e));
        setUtilRows([]);
        setPstops(null);
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [from, to, site]);

  // Fleet utilization = total active hours the robots ran ÷ expected module
  // hours. Expected = active modules (non-spare, metric-eligible robots) ×
  // site available hrs/day × scheduled days in the range. Active hours sum
  // every robot (spares included) across every day, so off-schedule runs and
  // spare swaps still count toward the work done.
  const fleetUtil = useMemo(() => {
    const cfg = SITES.find((s) => s.name === site);
    if (!cfg || !cfg.availableHrsPerDay || from > to) return null;
    const modules = ROBOTS.filter(
      (r) => r.site === site && !r.spare && !r.excludeFromMetrics
    ).length;
    let scheduledDays = 0;
    const end = new Date(to + "T00:00:00");
    for (let d = new Date(from + "T00:00:00"); d <= end; d = addDays(d, 1)) {
      if (cfg.scheduledDays.includes(d.getDay())) scheduledDays++;
    }
    const expectedHours = modules * cfg.availableHrsPerDay * scheduledDays;
    if (expectedHours <= 0) return null;
    const activeHours = utilRows.reduce(
      (sum, r) => sum + (Number.isFinite(Number(r.hoursSum)) ? Number(r.hoursSum) : 0),
      0
    );
    return { pct: (activeHours / expectedHours) * 100, activeHours, expectedHours };
  }, [utilRows, site, from, to]);

  // Avg hrs/module/day: mean of the h/robot value each utilization bar shows
  // in its tooltip (day's hours ÷ robots that ran). Days with no hours or no
  // robots show no h/robot on the bar, so they're left out of the average.
  const avgHrsPerModule = useMemo(() => {
    let sum = 0;
    let days = 0;
    for (const r of utilRows) {
      if (r.utilPctAvg === null || r.utilPctAvg === undefined) continue;
      const hrs = Number(r.hoursSum ?? 0);
      const robots = Number(r.robotsCount ?? 0);
      if (hrs > 0 && robots > 0) {
        sum += hrs / robots;
        days += 1;
      }
    }
    return days > 0 ? { avg: sum / days, days } : null;
  }, [utilRows]);

  // Weekly Slack post text, built from the numbers already on the tab.
  const slackText = useMemo(() => {
    const cfg = SITES.find((s) => s.name === site);
    if (!cfg || from > to) return "";
    const modules = ROBOTS.filter(
      (r) => r.site === site && !r.spare && !r.excludeFromMetrics
    ).length;

    // Scheduled days in the range, in order.
    const scheduled: string[] = [];
    const end = new Date(to + "T00:00:00");
    for (let d = new Date(from + "T00:00:00"); d <= end; d = addDays(d, 1)) {
      if (cfg.scheduledDays.includes(d.getDay())) scheduled.push(fmtDate(d));
    }

    // Actual: robots that ran (>10% util) per scheduled day, grouped by count.
    const robotsByDay = new Map(
      utilRows.map((r) => [r.bucket, Number(r.robotsCount ?? 0)])
    );
    const groups = new Map<number, string[]>();
    for (const day of scheduled) {
      const n = robotsByDay.get(day) ?? 0;
      if (!groups.has(n)) groups.set(n, []);
      groups.get(n)!.push(day);
    }
    // Every scheduled day at full strength → "N/N"; otherwise list each
    // count with its days, in date order (e.g. "0 M | 4 T | 10 Th/F").
    const actual =
      groups.size === 1 && groups.has(modules) && modules > 0
        ? `${modules}/${modules}`
        : Array.from(groups)
            .map(([n, days]) => `${n} ${slackDays(days, scheduled)}`)
            .join(" | ") || "0";

    // P-stops detail: top ingredient and top module, in parentheses.
    const total = pstops?.totalPstops ?? 0;
    const topIng = pstops?.topIngredients?.[0];
    const topMod = pstops?.topModules?.[0];
    const detail: string[] = [];
    if (topIng) {
      detail.push(
        topIng.pstops === total
          ? `All w/ ${topIng.ingredient}`
          : `${topIng.pstops} w/ ${topIng.ingredient}`
      );
    }
    if (topMod) detail.push(`${topMod.pstops} from SN${topMod.sn}`);

    const lines = [
      site,
      `Site metrics ${shortDate(from)} - ${shortDate(to)}`,
      `Utilization: ${(fleetUtil?.pct ?? 0).toFixed(1)}%`,
      `Expected: ${modules}/${modules} ${slackDays(scheduled, scheduled)}`,
      `Actual: ${actual}`,
      `Avg. hrs/module/day: ${avgHrsPerModule ? avgHrsPerModule.avg.toFixed(2) : "0"}`,
      `P-stops: ${total}${detail.length ? ` (${detail.join(", ")})` : ""}`,
    ];
    return lines.join("\n");
  }, [site, from, to, utilRows, pstops, fleetUtil, avgHrsPerModule]);

  // Editable copy of the text; resets whenever the generated text changes.
  const [slackDraft, setSlackDraft] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    setSlackDraft(slackText);
    setCopied(false);
  }, [slackText]);

  const buckets = useMemo(
    () => Array.from(new Set(utilRows.map((r) => r.bucket))).sort(),
    [utilRows]
  );
  const matrix = useMemo(() => {
    const m = new Map<string, Map<string, RollupRow>>();
    for (const r of utilRows) {
      if (!m.has(r.site)) m.set(r.site, new Map());
      m.get(r.site)!.set(r.bucket, r);
    }
    return m;
  }, [utilRows]);

  return (
    <div>
      {/* Controls */}
      <section className="mb-5 rounded-xl border border-line bg-card p-5">
        <div className="flex flex-wrap items-end gap-4">
          <div>
            <label className="block text-[10px] uppercase tracking-wider text-muted mb-1">
              From
            </label>
            <input
              type="date"
              value={from}
              max={to}
              onChange={(e) => setFrom(e.target.value)}
              className="bg-card border border-line rounded-md px-2 py-1 text-sm focus:outline-none focus:border-zinc-400"
            />
          </div>
          <div>
            <label className="block text-[10px] uppercase tracking-wider text-muted mb-1">
              To
            </label>
            <input
              type="date"
              value={to}
              min={from}
              max={fmtDate(today)}
              onChange={(e) => setTo(e.target.value)}
              className="bg-card border border-line rounded-md px-2 py-1 text-sm focus:outline-none focus:border-zinc-400"
            />
          </div>
          <div>
            <label className="block text-[10px] uppercase tracking-wider text-muted mb-1">
              Site
            </label>
            <select
              value={site}
              onChange={(e) => setSite(e.target.value)}
              className="bg-card border border-line rounded-md px-2 py-1 text-sm focus:outline-none focus:border-zinc-400"
            >
              {METRIC_SITES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      {/* Status / errors */}
      {error ? (
        <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">
          {error}
        </div>
      ) : null}
      {loading ? <div className="mb-4 text-muted text-sm">Loading…</div> : null}
      {!loading && !error && pstops && pstops.sessions === 0 ? (
        <div className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          No pstop data for this range yet. Data updates nightly; for older
          dates, run the backfill:{" "}
          <code>/api/metrics/backfill?from={from}&amp;to={to}</code> (editor
          only).
        </div>
      ) : null}

      {/* KPI cards */}
      <section className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-5">
        <KpiCard
          label="Fleet utilization"
          value={fleetUtil !== null ? fleetUtil.pct.toFixed(1) + "%" : "—"}
          sub={
            fleetUtil !== null
              ? `${fleetUtil.activeHours.toFixed(1)} active h ÷ ${fleetUtil.expectedHours.toLocaleString()} expected h`
              : "active hours ÷ expected module hours"
          }
        />
        <KpiCard
          label="Avg. hrs/module/day"
          value={avgHrsPerModule !== null ? avgHrsPerModule.avg.toFixed(2) + "h" : "—"}
          sub={
            avgHrsPerModule !== null
              ? `avg of daily h/robot over ${avgHrsPerModule.days} day${avgHrsPerModule.days === 1 ? "" : "s"}`
              : "avg of daily h/robot"
          }
        />
        <KpiCard
          label="Total pstops"
          value={pstops ? pstops.totalPstops.toLocaleString() : "—"}
          sub={
            pstops
              ? `${pstops.sessions.toLocaleString()} completed production sessions`
              : "completed production sessions"
          }
        />
      </section>

      {/* Utilization chart — same component as the Metrics tab */}
      <section className="mb-5 rounded-xl border border-line bg-card p-5">
        <div className="flex justify-between items-baseline mb-3">
          <h2 className="text-base font-semibold">Utilization % over time</h2>
          <span className="text-xs text-muted">
            {site} · {from} – {to}
          </span>
        </div>
        <LineChart
          buckets={buckets}
          matrix={matrix}
          sites={site ? [site] : []}
          metric="utilPctAvg"
          yMax={150}
        />
      </section>

      {/* Pstops per day — same day columns as the utilization chart */}
      <section className="mb-5 rounded-xl border border-line bg-card p-5">
        <div className="flex justify-between items-baseline mb-3">
          <h2 className="text-base font-semibold">Pstops per day</h2>
          <span className="text-xs text-muted">by session start date</span>
        </div>
        <PstopBarChart buckets={buckets} perDay={pstops?.perDay ?? []} />
      </section>

      {/* Top lists */}
      <section className="grid grid-cols-2 gap-4">
        <TopList
          title="Top modules by pstops"
          rows={(pstops?.topModules ?? []).map((m) => ({
            key: String(m.sn),
            label: `SN${m.sn} ${m.nickname}${m.spare ? " · spare" : ""}`,
            value: m.pstops,
          }))}
        />
        <TopList
          title="Top ingredients by pstops"
          rows={(pstops?.topIngredients ?? []).map((i) => ({
            key: i.ingredient,
            label: i.ingredient,
            value: i.pstops,
          }))}
        />
      </section>

      {/* Weekly Slack post */}
      <section className="mt-5 rounded-xl border border-line bg-card p-5">
        <div className="flex flex-wrap justify-between items-baseline gap-2 mb-3">
          <h2 className="text-base font-semibold">Slack summary</h2>
          <span className="text-xs text-muted">
            generated from this tab · edit before copying
          </span>
        </div>
        <textarea
          value={slackDraft}
          onChange={(e) => {
            setSlackDraft(e.target.value);
            setCopied(false);
          }}
          rows={Math.max(8, slackDraft.split("\n").length + 1)}
          className="w-full bg-card border border-line rounded-md px-3 py-2 text-sm font-mono focus:outline-none focus:border-zinc-400"
        />
        <div className="mt-2 flex items-center gap-3">
          <button
            type="button"
            disabled={loading || !slackDraft}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(slackDraft);
                setCopied(true);
              } catch {
                setCopied(false);
              }
            }}
            className="rounded-md border border-line px-3 py-1 text-sm font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
          >
            Copy
          </button>
          {copied ? <span className="text-xs text-muted">Copied</span> : null}
          {slackDraft !== slackText ? (
            <button
              type="button"
              onClick={() => setSlackDraft(slackText)}
              className="text-xs text-muted underline"
            >
              Reset edits
            </button>
          ) : null}
        </div>
      </section>
    </div>
  );
}

// ---- Pstops per day (inline SVG, geometry matches LineChart) ------------
function PstopBarChart({
  buckets,
  perDay,
}: {
  buckets: string[];
  perDay: { date: string; pstops: number }[];
}) {
  const [hover, setHover] = useState<{
    date: string;
    pstops: number;
    x: number;
    y: number;
    w: number; // rendered chart width, for edge clamping
  } | null>(null);

  if (buckets.length === 0) {
    return (
      <div className="text-muted text-sm py-6 text-center">
        No data for this range.
      </div>
    );
  }

  const byDate = new Map(perDay.map((d) => [d.date, d.pstops]));
  const maxV = Math.max(1, ...buckets.map((b) => byDate.get(b) ?? 0));
  // Round the axis up to a "nice" number.
  const mag = Math.pow(10, Math.floor(Math.log10(maxV)));
  const yMax = Math.ceil(maxV / mag) * mag;
  const yTicks = [0, yMax / 4, yMax / 2, (yMax * 3) / 4, yMax];

  const W = Math.max(800, buckets.length * 48);
  const H = 220;
  const padL = 40;
  const padR = 16;
  const padT = 12;
  const padB = 40;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const groupW = plotW / buckets.length;
  const barW = Math.max(2, groupW * 0.8);
  const groupCenter = (i: number) => padL + groupW * (i + 0.5);
  const yFor = (v: number) => padT + plotH - (v / yMax) * plotH;

  return (
    <div className="w-full overflow-x-auto relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full"
        style={{ minWidth: 600 }}
        onMouseLeave={() => setHover(null)}
      >
        {yTicks.map((t) => (
          <g key={t}>
            <line
              x1={padL}
              x2={W - padR}
              y1={yFor(t)}
              y2={yFor(t)}
              stroke="currentColor"
              strokeOpacity="0.08"
            />
            <text
              x={padL - 4}
              y={yFor(t) + 4}
              textAnchor="end"
              fontSize="10"
              fill="currentColor"
              opacity="0.5"
            >
              {Number.isInteger(t) ? t : t.toFixed(1)}
            </text>
          </g>
        ))}
        <line
          x1={padL}
          x2={W - padR}
          y1={yFor(0)}
          y2={yFor(0)}
          stroke="currentColor"
          strokeOpacity="0.2"
        />
        {buckets.map((b, i) => {
          const step = Math.ceil(buckets.length / 14);
          if (i % step !== 0 && i !== buckets.length - 1) return null;
          const f = formatBucket(b, "day");
          return (
            <g key={b}>
              <text
                x={groupCenter(i)}
                y={H - padB + 14}
                textAnchor="middle"
                fontSize="10"
                fill="currentColor"
                opacity="0.7"
              >
                {f.line1}
              </text>
              <text
                x={groupCenter(i)}
                y={H - padB + 26}
                textAnchor="middle"
                fontSize="9"
                fill="currentColor"
                opacity="0.5"
              >
                {f.line2}
              </text>
            </g>
          );
        })}
        {buckets.map((b, i) => {
          const v = byDate.get(b) ?? 0;
          if (v === 0) return null;
          const x = groupCenter(i) - barW / 2;
          const y = yFor(v);
          return (
            <rect
              key={b}
              x={x}
              y={y}
              width={barW}
              height={Math.max(0.5, yFor(0) - y)}
              fill="#dc2626"
              opacity={0.85}
              style={{ cursor: "pointer" }}
              onMouseEnter={(e) => {
                const svg = (e.currentTarget as SVGRectElement).ownerSVGElement;
                if (!svg) return;
                const rect = svg.getBoundingClientRect();
                setHover({
                  date: b,
                  pstops: v,
                  x: groupCenter(i) * (rect.width / W),
                  y: y * (rect.height / H),
                  w: rect.width,
                });
              }}
            >
              <title>{`${b} · ${v} pstops`}</title>
            </rect>
          );
        })}
      </svg>
      {hover ? (
        <div
          className="pointer-events-none absolute z-10 rounded-md border border-line bg-card shadow-lg px-3 py-2 text-xs"
          style={(() => {
            // The scroll wrapper clips anything outside it, so keep the
            // tooltip inside: tall bars (top near the chart's top edge) get
            // it just below the bar top instead of above, and bars near the
            // left/right edges anchor it to that side instead of centering.
            const above = hover.y >= 48;
            const tx =
              hover.x < 90 ? "0%" : hover.x > hover.w - 90 ? "-100%" : "-50%";
            return {
              left: hover.x,
              top: above ? hover.y - 8 : hover.y + 8,
              transform: `translate(${tx}, ${above ? "-100%" : "0%"})`,
              whiteSpace: "nowrap" as const,
            };
          })()}
        >
          <span className="text-muted">{hover.date} · </span>
          <span className="font-semibold text-ink tabular-nums">
            {hover.pstops} pstop{hover.pstops === 1 ? "" : "s"}
          </span>
        </div>
      ) : null}
    </div>
  );
}

// ---- Top-N list with competition ranks (ties share a rank) --------------
function TopList({
  title,
  rows,
}: {
  title: string;
  rows: { key: string; label: string; value: number }[];
}) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div className="rounded-xl border border-line bg-card p-5">
      <h2 className="text-base font-semibold mb-3">{title}</h2>
      {rows.length === 0 ? (
        <div className="text-muted text-sm">No pstops in this range.</div>
      ) : (
        <table className="w-full text-sm">
          <tbody>
            {rows.map((r, i) => {
              const rank =
                i > 0 && rows[i - 1].value === r.value
                  ? rows.findIndex((x) => x.value === r.value) + 1
                  : i + 1;
              return (
                <tr key={r.key} className="border-t border-line first:border-t-0">
                  <td className="py-1.5 pr-2 text-muted tabular-nums w-6">{rank}</td>
                  <td className="py-1.5 pr-2 text-ink">{r.label}</td>
                  <td className="py-1.5 pr-2 w-1/3">
                    <div
                      className="h-2 rounded-sm bg-red-600 opacity-80"
                      style={{ width: `${(r.value / max) * 100}%` }}
                    />
                  </td>
                  <td className="py-1.5 text-right tabular-nums font-medium w-12">
                    {r.value.toLocaleString()}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
