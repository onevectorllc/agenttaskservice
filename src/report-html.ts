// Copyright (c) 2026 OneVector LLC
// SPDX-License-Identifier: MIT
//
// The report as HTML for the LAN web UI: inline SVG charts drawn on the server, no script
// (the UI's CSP forbids it). Colors come from classes in the UI stylesheet, so light and dark
// themes both work. Hover text uses SVG <title>. Every chart has its numbers in a table below.
import type { Report } from "./report.js";

/** Escape for HTML text and attributes. */
function h(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Chart CSS, appended to the UI stylesheet. Categorical slots are the validated default palette. */
export const REPORT_CSS = `
.viz{--s1:#257de0;--s2:#f47230;--s3:#00b894;--s4:#f2a600;--grid:#e7e5e4;--axis:#78716c;--band:#e8f0fb;--neutral:#a8a29e}
@media (prefers-color-scheme:dark){.viz{--s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#d28e05;--grid:#292524;--axis:#a8a29e;--band:#16263d;--neutral:#57534e}}
.viz svg{width:100%;height:auto;display:block}.viz text{fill:var(--fg);font:12px system-ui,-apple-system,"Segoe UI",sans-serif}
.viz .ax text{fill:var(--muted)}.viz .ax line,.viz .ax path{stroke:var(--axis);stroke-width:1}.viz .grid line{stroke:var(--grid);stroke-width:1}
.viz .f1{fill:var(--s1)}.viz .f2{fill:var(--s2)}.viz .f3{fill:var(--s3)}.viz .f4{fill:var(--s4)}.viz .fn{fill:var(--neutral)}
.viz .l1{stroke:var(--s1);stroke-width:2;fill:none}.viz .l2{stroke:var(--s2);stroke-width:2;fill:none}.viz .ln{stroke:var(--neutral);stroke-width:2;fill:none;stroke-dasharray:6 4}
.viz .gap{stroke:var(--card);stroke-width:2}.viz .band{fill:var(--band)}.viz .tick{stroke:var(--fg);stroke-width:2}
.viz .flag{fill:var(--warn)}.viz .mark{stroke:var(--muted);stroke-width:1.5;stroke-dasharray:4 3}.viz .ring{stroke:var(--card);stroke-width:2}
.legend{display:flex;gap:16px;flex-wrap:wrap;margin:4px 0 8px;font-size:.9em;color:var(--muted)}.legend span{display:inline-flex;align-items:center;gap:6px}
.sw{display:inline-block;width:12px;height:12px;border-radius:3px}.sw.f1{background:var(--s1)}.sw.f2{background:var(--s2)}.sw.f3{background:var(--s3)}.sw.f4{background:var(--s4)}.sw.fn{background:var(--neutral)}
.sw.line{height:3px;border-radius:0}.sw.dash{height:0;border-top:3px dashed var(--neutral);background:none}.sw.bandsw{background:var(--band);border:1px solid var(--line)}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin:8px 0 16px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px}.tile b{display:block;font-size:1.4em;font-variant-numeric:tabular-nums}.tile span{color:var(--muted);font-size:.85em}
form.filters{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end;margin:8px 0 16px}form.filters fieldset{border:1px solid var(--line);border-radius:6px;margin:0;padding:6px 10px}
form.filters label{margin-right:10px;white-space:nowrap}details{margin:6px 0 18px}summary{cursor:pointer;color:var(--accent)}
.chart{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px 16px;margin:12px 0}.chart h2{margin:0 0 2px}.chart p.what{margin:0 0 6px;color:var(--muted);font-size:.9em}
`;

const W = 900;
const H = 280;
const M = { top: 16, right: 16, bottom: 56, left: 52 };
const IW = W - M.left - M.right;
const IH = H - M.top - M.bottom;

const fmt = (v: number) => (Math.abs(v) >= 100 ? String(Math.round(v)) : String(Math.round(v * 100) / 100));
const pct = (v: number | null) => (v === null ? "n/a" : `${Math.round(v * 100)}%`);
const nm = (v: number | null | undefined) => (v === null || v === undefined ? "not measured" : fmt(v));

/** Round step ticks from 0 (or min) to at least max. */
function ticks(max: number, min = 0, count = 5): number[] {
  const span = Math.max(max - min, 1e-9);
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.floor(min / step) * step; v <= max + step * 0.999; v += step) out.push(Math.round(v * 1e9) / 1e9);
  return out;
}

/** A bar with 4 px rounded data end, anchored square at the baseline. */
function bar(x: number, y: number, w: number, hgt: number, cls: string, title: string): string {
  if (hgt <= 0.5) return `<rect x="${x.toFixed(1)}" y="${(y + hgt - 1).toFixed(1)}" width="${w.toFixed(1)}" height="1" class="${cls}"><title>${h(title)}</title></rect>`;
  const r = Math.min(4, w / 2, hgt);
  const d = `M${x.toFixed(1)},${(y + hgt).toFixed(1)}V${(y + r).toFixed(1)}Q${x.toFixed(1)},${y.toFixed(1)} ${(x + r).toFixed(1)},${y.toFixed(1)}H${(x + w - r).toFixed(1)}Q${(x + w).toFixed(1)},${y.toFixed(1)} ${(x + w).toFixed(1)},${(y + r).toFixed(1)}V${(y + hgt).toFixed(1)}Z`;
  return `<path d="${d}" class="${cls}"><title>${h(title)}</title></path>`;
}

function yAxis(max: number, unit: string, min = 0): { scale: (v: number) => number; svg: string; top: number } {
  const t = ticks(max, min);
  const top = t[t.length - 1];
  const bottom = t[0];
  const scale = (v: number) => M.top + IH - ((v - bottom) / (top - bottom || 1)) * IH;
  const svg =
    `<g class="grid">${t.map((v) => `<line x1="${M.left}" x2="${W - M.right}" y1="${scale(v).toFixed(1)}" y2="${scale(v).toFixed(1)}"/>`).join("")}</g>` +
    `<g class="ax">${t.map((v) => `<text x="${M.left - 6}" y="${(scale(v) + 4).toFixed(1)}" text-anchor="end">${fmt(v)}</text>`).join("")}` +
    `<text transform="translate(12 ${M.top + IH / 2}) rotate(-90)" text-anchor="middle">${h(unit)}</text>` +
    `<line x1="${M.left}" x2="${W - M.right}" y1="${M.top + IH}" y2="${M.top + IH}"/></g>`;
  return { scale, svg, top };
}

/** Category labels under bands; thinned so they never collide. */
function xLabels(labels: string[], band: number, x0 = M.left): string {
  const every = Math.max(1, Math.ceil(labels.length / Math.floor(IW / 70)));
  return `<g class="ax">${labels
    .map((l, i) => (i % every ? "" : `<text x="${(x0 + band * i + band / 2).toFixed(1)}" y="${M.top + IH + 16}" text-anchor="middle">${h(l.length > 12 ? `${l.slice(0, 11)}…` : l)}</text>`))
    .join("")}</g>`;
}

function svg(label: string, body: string): string {
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${h(label)}">${body}</svg>`;
}

function legend(items: [string, string][]): string {
  return `<div class="legend">${items.map(([cls, text]) => `<span>${cls ? `<i class="sw ${cls}"></i>` : ""}${h(text)}</span>`).join("")}</div>`;
}

function chart(title: string, what: string, body: string, tableHtml: string): string {
  return `<section class="chart viz"><h2>${h(title)}</h2><p class="what">${h(what)}</p>${body}<details><summary>Show the numbers</summary>${tableHtml}</details></section>`;
}

function htmlTable(head: string[], rows: unknown[][], numeric: boolean[] = []): string {
  if (!rows.length) return '<p class="muted">No data.</p>';
  const th = head.map((x, i) => `<th${numeric[i] ? ' class="num"' : ""}>${h(x)}</th>`).join("");
  const tr = rows.map((r) => `<tr>${r.map((c, i) => `<td${numeric[i] ? ' class="num"' : ""}>${h(c)}</td>`).join("")}</tr>`).join("");
  return `<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div>`;
}

const noData = (what: string) => `<p class="muted">No ${h(what)} in this selection.</p>`;
const SIZE_CLASS: Record<string, string> = { S: "f1", M: "f2", L: "f3" };
const sizeClass = (s?: string) => SIZE_CLASS[(s ?? "").toUpperCase()] ?? "f4";
const taskLabel = (t: { project: string; id?: string; seq: number }, multi: boolean) => `${multi ? `${t.project}/` : ""}${t.id ?? `#${t.seq}`}`;

/** Chart 1. The last 60 tasks; the table has them all. */
function etaVsActual(r: Report): string {
  const multi = r.query.projects.length > 1;
  const all = r.tasks.filter((t) => typeof t.eta_h === "number");
  const shown = all.slice(-60);
  const rows = r.tasks.map((t) => [taskLabel(t, multi), t.size ?? "unknown", t.kind ?? "unknown", nm(t.eta_h), nm(t.p90_h), nm(t.actual_h), t.variance === null ? "n/a" : `${t.variance > 0 ? "+" : ""}${Math.round(t.variance * 100)}%`, t.over_p90 ? "over P90" : ""]);
  const table = htmlTable(["Task", "Size", "Kind", "ETA h", "P90 h", "Actual h", "Variance", ""], rows, [false, false, false, true, true, true, true, false]);
  if (!shown.length) return chart("1. ETA vs actual per task", "Each task's estimate next to its actual active hours.", noData("tasks with an ETA"), table);
  const max = Math.max(...shown.map((t) => Math.max(t.eta_h ?? 0, t.p90_h ?? 0, t.actual_h ?? 0)), 0.5);
  const y = yAxis(max, "hours");
  const band = IW / shown.length;
  const bw = Math.max(2, Math.min(18, (band - 6) / 2));
  let marks = "";
  shown.forEach((t, i) => {
    const x = M.left + band * i + band / 2;
    const label = taskLabel(t, multi);
    marks += bar(x - bw - 1, y.scale(t.eta_h!), bw, y.scale(0) - y.scale(t.eta_h!), "fn", `${label}: ETA ${fmt(t.eta_h!)} h`);
    marks += bar(x + 1, y.scale(t.actual_h!), bw, y.scale(0) - y.scale(t.actual_h!), sizeClass(t.size), `${label} (${t.size ?? "?"} ${t.kind ?? ""}): actual ${fmt(t.actual_h!)} h`);
    if (typeof t.p90_h === "number") marks += `<line class="tick" x1="${(x - bw - 3).toFixed(1)}" x2="${(x + bw + 3).toFixed(1)}" y1="${y.scale(t.p90_h).toFixed(1)}" y2="${y.scale(t.p90_h).toFixed(1)}"><title>${h(`${label}: P90 ${fmt(t.p90_h)} h`)}</title></line>`;
    if (t.over_p90) marks += `<path class="flag" d="M${(x + 1 + bw / 2).toFixed(1)},${(y.scale(t.actual_h!) - 12).toFixed(1)}l5,8h-10z"><title>${h(`${label} is over its P90`)}</title></path>`;
  });
  const flagged = shown.filter((t) => t.over_p90).length;
  const body =
    legend([["fn", "ETA"], ["f1", "Actual, S"], ["f2", "Actual, M"], ["f3", "Actual, L"], ["f4", "Actual, other size"]]) +
    svg(`ETA vs actual hours for ${shown.length} tasks; ${flagged} over P90`, y.svg + marks + xLabels(shown.map((t) => taskLabel(t, multi)), band)) +
    `<p class="muted">Black tick: P90. Triangle: over P90 (${flagged}).${all.length > shown.length ? ` Showing the last ${shown.length} of ${all.length} tasks.` : ""}</p>`;
  return chart("1. ETA vs actual per task", "Each task's estimate (gray) next to its actual active hours (colored by size), in end order.", body, table);
}

/** Chart 2. Ratio points, rolling median line, 0.8 to 1.2 band. */
function accuracy(r: Report): string {
  const multi = r.query.projects.length > 1;
  const table = htmlTable(["Ended", "Task", "Actual / ETA", "Rolling median (10)"], r.accuracy.map((a) => [(a.ended ?? "").slice(0, 10), `${multi ? `${a.project}/` : ""}${a.id}`, a.ratio, a.rolling_median]), [false, false, true, true]);
  if (!r.accuracy.length) return chart("2. Estimate accuracy over time", "Actual / ETA per task; 1 means on estimate.", noData("tasks with an ETA"), table);
  const max = Math.max(2, ...r.accuracy.map((a) => a.ratio));
  const y = yAxis(max, "actual / ETA");
  const n = r.accuracy.length;
  const x = (i: number) => M.left + (n === 1 ? IW / 2 : (IW * i) / (n - 1));
  const bandSvg = `<rect class="band" x="${M.left}" width="${IW}" y="${y.scale(1.2).toFixed(1)}" height="${(y.scale(0.8) - y.scale(1.2)).toFixed(1)}"><title>On estimate: 0.8 to 1.2</title></rect>`;
  const line = `<path class="l2" d="${r.accuracy.map((a, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y.scale(a.rolling_median).toFixed(1)}`).join("")}"/>`;
  const dots = r.accuracy
    .map((a, i) => `<circle class="f1 ring" cx="${x(i).toFixed(1)}" cy="${y.scale(a.ratio).toFixed(1)}" r="4.5"><title>${h(`${multi ? `${a.project}/` : ""}${a.id}: ${a.ratio} (rolling median ${a.rolling_median})`)}</title></circle>`)
    .join("");
  const last = r.accuracy[n - 1];
  const endLabel = `<text x="${Math.min(x(n - 1) + 6, W - M.right - 90).toFixed(1)}" y="${(y.scale(last.rolling_median) - 8).toFixed(1)}">median ${last.rolling_median}</text>`;
  const labels = xLabels(r.accuracy.map((a) => (a.ended ?? "").slice(5, 10)), n === 1 ? IW : IW / (n - 1), n === 1 ? M.left : M.left - IW / (n - 1) / 2);
  const body = legend([["f1", "Actual / ETA per task"], ["f2 line", "Rolling median of the last 10"], ["bandsw", "On estimate (0.8 to 1.2)"]]) + svg(`Estimate accuracy: rolling median now ${last.rolling_median}`, bandSvg + y.svg + line + dots + endLabel + labels);
  return chart("2. Estimate accuracy over time", "Actual / ETA per finished task, in end order. A median drifting into the band means estimates are improving.", body, table);
}

/** Chart 3. Planned vs actual hours per phase. */
function phases(r: Report): string {
  const multi = r.query.projects.length > 1;
  const rows = r.phases.map((p) => [`${multi ? `${p.project}/` : ""}${p.id}`, nm(p.planned_h), nm(p.actual_h), p.tasks, p.source]);
  const table = htmlTable(["Phase", "Planned h", "Actual h", "Tasks", "Source"], rows, [false, true, true, true, false]);
  const ps = r.phases.filter((p) => p.planned_h !== null || p.actual_h !== null).slice(-30);
  if (!ps.length) return chart("3. Planned vs actual by phase", "Planned and actual hours per phase.", noData("phases"), table);
  const y = yAxis(Math.max(0.5, ...ps.map((p) => Math.max(p.planned_h ?? 0, p.actual_h ?? 0))), "hours");
  const band = IW / ps.length;
  const bw = Math.max(3, Math.min(28, (band - 8) / 2));
  let marks = "";
  ps.forEach((p, i) => {
    const x = M.left + band * i + band / 2;
    const l = `${multi ? `${p.project}/` : ""}${p.id}`;
    if (p.planned_h !== null) marks += bar(x - bw - 1, y.scale(p.planned_h), bw, y.scale(0) - y.scale(p.planned_h), "fn", `${l}: planned ${fmt(p.planned_h)} h`);
    if (p.actual_h !== null) marks += bar(x + 1, y.scale(p.actual_h), bw, y.scale(0) - y.scale(p.actual_h), "f1", `${l}: actual ${fmt(p.actual_h)} h`);
  });
  const body = legend([["fn", "Planned"], ["f1", "Actual"]]) + svg("Planned vs actual hours by phase", y.svg + marks + xLabels(ps.map((p) => `${multi ? `${p.project}/` : ""}${p.id}`), band));
  return chart("3. Planned vs actual by phase", "Planned hours (from the phase line, or the sum of task ETAs) against actual hours.", body, table);
}

/** Chart 4. Burn-up for one project. */
function burnup(r: Report): string {
  if (!r.burnup) return chart("4. Burn-up", "Cumulative planned against actual hours.", '<p class="muted">Choose one project in the filter to see its burn-up.</p>', "");
  const b = r.burnup;
  const table = htmlTable(["Date", "Cumulative planned h", "Cumulative actual h"], b.points.map((p) => [p.date, p.planned_h, p.actual_h]), [false, true, true]);
  const t = (d: string) => Date.parse(`${d.slice(0, 10)}T00:00:00Z`);
  const pts = b.points.filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && Number.isFinite(t(p.date)));
  if (!pts.length) return chart("4. Burn-up", "Cumulative planned against actual hours.", noData("finished tasks with end dates"), table);
  const dates = [...pts.map((p) => t(p.date)), ...[b.finish, b.finish_p90, b.target].filter((d): d is string => !!d && !Number.isNaN(t(d))).map(t)];
  const t0 = Math.min(...dates);
  const t1 = Math.max(...dates, t0 + 86_400_000);
  const x = (ms: number) => M.left + ((ms - t0) / (t1 - t0)) * IW;
  const y = yAxis(Math.max(0.5, ...pts.map((p) => Math.max(p.planned_h, p.actual_h))), "hours");
  const path = (k: "planned_h" | "actual_h", cls: string) => `<path class="${cls}" d="${pts.map((p, i) => `${i ? "L" : "M"}${x(t(p.date)).toFixed(1)},${y.scale(p[k]).toFixed(1)}`).join("")}"/>`;
  const dots = pts.map((p) => `<circle class="f1 ring" cx="${x(t(p.date)).toFixed(1)}" cy="${y.scale(p.actual_h).toFixed(1)}" r="4"><title>${h(`${p.date}: actual ${p.actual_h} h, planned ${p.planned_h} h`)}</title></circle>`).join("");
  const vline = (d: string | null, label: string, dy: number) =>
    d && !Number.isNaN(t(d)) ? `<line class="mark" x1="${x(t(d)).toFixed(1)}" x2="${x(t(d)).toFixed(1)}" y1="${M.top}" y2="${M.top + IH}"><title>${h(`${label}: ${d}`)}</title></line><text x="${(x(t(d)) - 4).toFixed(1)}" y="${M.top + 12 + dy}" text-anchor="end">${h(label)} ${h(d.slice(0, 10))}</text>` : "";
  const anchor = ["start", "middle", "end"];
  const xt = [t0, (t0 + t1) / 2, t1].map((ms, i) => `<text x="${x(ms).toFixed(1)}" y="${M.top + IH + 16}" text-anchor="${anchor[i]}">${new Date(ms).toISOString().slice(0, 10)}</text>`).join("");
  const body =
    legend([["dash", "Cumulative planned (task ETAs)"], ["f1 line", "Cumulative actual"], ["", "Dashed verticals: planned, forecast and P90 finish"]]) +
    svg("Burn-up of planned vs actual hours", y.svg + path("planned_h", "ln") + path("actual_h", "l1") + dots + vline(b.target, "planned", 28) + vline(b.finish, "forecast", 0) + vline(b.finish_p90, "P90", 14) + `<g class="ax">${xt}</g>`);
  return chart("4. Burn-up", "Cumulative planned hours against cumulative actual hours by end date, with the latest forecast finish.", body, table);
}

/** Chart 5. Active vs blocked per phase, stacked, with rework. */
function whereTimeWent(r: Report): string {
  const multi = r.query.projects.length > 1;
  const table = htmlTable(["Phase", "Active min", "Blocked min", "Rework"], r.phases.map((p) => [`${multi ? `${p.project}/` : ""}${p.id}`, p.active_min, p.blocked_min, p.rework]), [false, true, true, true]);
  const ps = r.phases.filter((p) => p.active_min + p.blocked_min > 0).slice(-30);
  if (!ps.length) return chart("5. Where time went", "Active against blocked minutes per phase.", noData("measured time"), table);
  const y = yAxis(Math.max(...ps.map((p) => (p.active_min + p.blocked_min) / 60)), "hours");
  const band = IW / ps.length;
  const bw = Math.max(4, Math.min(40, band - 12));
  let marks = "";
  ps.forEach((p, i) => {
    const x = M.left + band * i + (band - bw) / 2;
    const l = `${multi ? `${p.project}/` : ""}${p.id}`;
    const a = p.active_min / 60;
    const b = p.blocked_min / 60;
    // Square at the seam, rounded only at the top of the stack; a 2 px surface gap between segments.
    marks += `<rect class="f1" x="${x.toFixed(1)}" y="${y.scale(a).toFixed(1)}" width="${bw.toFixed(1)}" height="${(y.scale(0) - y.scale(a)).toFixed(1)}"><title>${h(`${l}: active ${p.active_min} min`)}</title></rect>`;
    if (b > 0) marks += bar(x, y.scale(a + b), bw, Math.max(0, y.scale(a) - y.scale(a + b) - 2), "f4", `${l}: blocked ${p.blocked_min} min`);
    if (p.rework) marks += `<text x="${(x + bw / 2).toFixed(1)}" y="${(y.scale(a + b) - 6).toFixed(1)}" text-anchor="middle">↻${p.rework}</text>`;
  });
  const body = legend([["f1", "Active"], ["f4", "Blocked"], ["", "↻ rework count"]]) + svg("Active and blocked hours per phase", y.svg + marks + xLabels(ps.map((p) => `${multi ? `${p.project}/` : ""}${p.id}`), band));
  return chart("5. Where time went", "Active and blocked time per phase; blocked time does not count against the ETA.", body, table);
}

/** Chart 6. Tokens per phase, only when measured. */
function tokens(r: Report): string {
  if (!r.tokens_measured) return "";
  const multi = r.query.projects.length > 1;
  const ps = r.phases.filter((p) => p.tokens !== null).slice(-30);
  const table = htmlTable(["Phase", "Tokens"], r.phases.map((p) => [`${multi ? `${p.project}/` : ""}${p.id}`, nm(p.tokens)]), [false, true]);
  if (!ps.length) return chart("6. Tokens", "Tokens per phase.", noData("phases with tokens"), table);
  const y = yAxis(Math.max(...ps.map((p) => p.tokens! / 1000)), "thousand tokens");
  const band = IW / ps.length;
  const bw = Math.max(4, Math.min(40, band - 12));
  const marks = ps.map((p, i) => bar(M.left + band * i + (band - bw) / 2, y.scale(p.tokens! / 1000), bw, y.scale(0) - y.scale(p.tokens! / 1000), "f1", `${multi ? `${p.project}/` : ""}${p.id}: ${p.tokens} tokens`)).join("");
  return chart("6. Tokens", "Tokens used per phase, where measured.", svg("Tokens per phase", y.svg + marks + xLabels(ps.map((p) => `${multi ? `${p.project}/` : ""}${p.id}`), band)), table);
}

/** Per-project comparison: median bias as dots against the on-estimate band, and the table. */
function comparison(r: Report): string {
  const rows = r.comparison.map((p) => [p.project, p.tasks, p.planned_h, p.actual_h, pct(p.within_eta), pct(p.within_p90), nm(p.bias), p.blocked_min, p.rework, (p.last_end ?? "").slice(0, 10)]);
  const table = htmlTable(["Project", "Tasks", "Planned h", "Actual h", "Within ETA", "Within P90", "Bias", "Blocked min", "Rework", "Last task"], rows, [false, true, true, true, true, true, true, true, true, false]);
  const ps = r.comparison.filter((p) => p.bias !== null);
  if (ps.length < 2) return `<section class="chart viz"><h2>Per-project comparison</h2><p class="what">How each project delivers against its estimates.</p>${table}</section>`;
  const rowH = 28;
  const hh = M.top + rowH * ps.length + 30;
  const left = 150;
  const iw = W - left - M.right;
  const max = Math.max(2, ...ps.map((p) => p.bias!));
  const t = ticks(max);
  const top = t[t.length - 1];
  const x = (v: number) => left + (v / top) * iw;
  const grid = `<rect class="band" x="${x(0.8).toFixed(1)}" width="${(x(1.2) - x(0.8)).toFixed(1)}" y="${M.top}" height="${rowH * ps.length}"/><g class="grid">${t.map((v) => `<line x1="${x(v).toFixed(1)}" x2="${x(v).toFixed(1)}" y1="${M.top}" y2="${M.top + rowH * ps.length}"/>`).join("")}</g><g class="ax">${t.map((v) => `<text x="${x(v).toFixed(1)}" y="${M.top + rowH * ps.length + 16}" text-anchor="middle">${fmt(v)}</text>`).join("")}</g>`;
  const dots = ps
    .map((p, i) => {
      const cy = M.top + rowH * i + rowH / 2;
      return `<text x="${left - 8}" y="${cy + 4}" text-anchor="end">${h(p.project.length > 20 ? `${p.project.slice(0, 19)}…` : p.project)}</text><line class="grid" x1="${left}" x2="${W - M.right}" y1="${cy}" y2="${cy}"/><circle class="f1 ring" cx="${x(p.bias!).toFixed(1)}" cy="${cy}" r="6"><title>${h(`${p.project}: bias ${p.bias} over ${Math.min(p.tasks, 10)} recent tasks; ${pct(p.within_p90)} within P90`)}</title></circle><text x="${(x(p.bias!) + 10).toFixed(1)}" y="${cy + 4}">${fmt(p.bias!)}</text>`;
    })
    .join("");
  const svgEl = `<svg viewBox="0 0 ${W} ${hh}" role="img" aria-label="Estimate bias per project">${grid}${dots}</svg>`;
  return `<section class="chart viz"><h2>Per-project comparison</h2><p class="what">Bias per project: median actual / ETA of its last 10 tasks. Inside the band (0.8 to 1.2) is on estimate.</p>${legend([["f1", "Bias"], ["bandsw", "On estimate"]])}${svgEl}${table}</section>`;
}

function tiles(r: Report): string {
  const t = r.tiles;
  const tile = (v: string, label: string) => `<div class="tile"><b>${h(v)}</b><span>${h(label)}</span></div>`;
  return `<div class="tiles">${[
    tile(String(t.tasks_done), "tasks done"),
    tile(`${fmt(t.planned_h)} / ${fmt(t.actual_h)} h`, "planned / actual"),
    tile(pct(t.within_eta), "within ETA"),
    tile(pct(t.within_p90), "within P90"),
    tile(t.bias === null ? "n/a" : fmt(t.bias), "bias (last 10)"),
    tile(
      t.forecast_finish ? t.forecast_finish.slice(0, 10) : "n/a",
      `forecast finish${t.forecast_finish_p90 ? `, P90 ${t.forecast_finish_p90.slice(0, 10)}` : ""}${t.expected_finish ? `; planned ${t.expected_finish.slice(0, 10)}` : ""}`,
    ),
    tile(String(t.warnings), "warnings"),
  ].join("")}</div>`;
}

export interface FilterState {
  all: string[];
  chosen: string[];
  since?: string;
  until?: string;
}

function filters(f: FilterState): string {
  const boxes = f.all.map((p) => `<label><input type="checkbox" name="project" value="${h(p)}"${f.chosen.includes(p) ? " checked" : ""}> ${h(p)}</label>`).join("");
  return `<form class="filters" method="get" action="/ui/metrics"><fieldset><legend>Projects (none ticked = all)</legend>${boxes || '<span class="muted">No projects have pushed metrics yet.</span>'}</fieldset>
<label>Since <input type="date" name="since" value="${h(f.since ?? "")}"></label><label>Until <input type="date" name="until" value="${h(f.until ?? "")}"></label><button class="primary">Apply</button> <a href="/ui/metrics">Reset</a></form>`;
}

export function reportHtml(r: Report, f: FilterState): string {
  const warnings = htmlTable(["When", "Project", "Scope", "ETA h", "Finish", "Reason"], r.warnings.slice(-20).reverse().map((w) => [w.at.replace("T", " ").slice(0, 16), w.project, w.scope ?? "", nm(w.eta_h), w.finish ?? "", w.reason ?? ""]));
  const notes = r.notes.length ? `<ul>${r.notes.map((n) => `<li>${h(n)}</li>`).join("")}</ul>` : '<p class="muted">None.</p>';
  const tok = r.tokens_measured ? "" : '<p class="muted">6. Tokens: not measured in this selection.</p>';
  return `<h1>Delivery metrics</h1><p class="muted">From the metrics lines projects push (numbers and ids only). Plain-text copy: the <code>metrics_report</code> MCP tool.</p>
${filters(f)}<h2>Summary</h2>${tiles(r)}${comparison(r)}${etaVsActual(r)}${accuracy(r)}${phases(r)}${burnup(r)}${whereTimeWent(r)}${tokens(r)}${tok}
<h2>Latest warnings</h2>${warnings}<h2>Data notes</h2>${notes}`;
}

