// Copyright (c) 2026 OneVector LLC
// SPDX-License-Identifier: MIT
//
// The cross-project metrics report: the same numbers as a project's own metrics report
// (ETA vs actual, accuracy over time, phases, burn-up, where time went, tokens), across
// the projects chosen, plus a per-project comparison. Pure functions of the stored lines,
// so the same input always gives the same output.
import { effectiveLines, finished, median, ratio, taskFacts, type MetricLine, type TaskFact } from "./metrics.js";

export interface ReportQuery {
  projects?: string[];
  /** Inclusive dates (YYYY-MM-DD or ISO), compared with each line's end or time. */
  since?: string;
  until?: string;
}

export interface ReportTask extends TaskFact {
  active_min: number;
  actual_h: number | null;
  /** actual / ETA - 1 */
  variance: number | null;
  over_p90: boolean;
}

export interface ReportPhase {
  project: string;
  id: string;
  planned_h: number | null;
  actual_h: number | null;
  /** From the phase line when present, else summed from its tasks. */
  source: "phase line" | "tasks";
  active_min: number;
  blocked_min: number;
  rework: number;
  tokens: number | null;
  tasks: number;
}

export interface ProjectRow {
  project: string;
  tasks: number;
  planned_h: number;
  actual_h: number;
  within_eta: number | null;
  within_p90: number | null;
  /** Median actual / ETA of the project's last 10 finished tasks. */
  bias: number | null;
  blocked_min: number;
  rework: number;
  last_end: string | null;
}

export interface Report {
  query: { projects: string[]; since: string | null; until: string | null };
  tiles: {
    tasks_done: number;
    planned_h: number;
    actual_h: number;
    within_eta: number | null;
    within_p90: number | null;
    bias: number | null;
    forecast_finish: string | null;
    forecast_finish_p90: string | null;
    /** The first plan's finish: what the forecast is measured against. */
    expected_finish: string | null;
    warnings: number;
  };
  /** Finished tasks in end-time order. */
  tasks: ReportTask[];
  /** Ratio actual / ETA per task with the rolling median of the last 10. */
  accuracy: { project: string; id: string; ended: string | null; ratio: number; rolling_median: number }[];
  phases: ReportPhase[];
  /** Only when one project is chosen. */
  burnup: { points: { date: string; planned_h: number; actual_h: number }[]; finish: string | null; finish_p90: string | null; target: string | null } | null;
  tokens_measured: boolean;
  comparison: ProjectRow[];
  warnings: { project: string; at: string; scope: string | null; eta_h: number | null; finish: string | null; reason: string | null }[];
  notes: string[];
}

const round = (v: number | null | undefined, d = 2): number | null => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const share = (part: number, whole: number) => (whole ? round(part / whole, 3) : null);
const day = (s: string | null | undefined) => (s ? s.slice(0, 10) : null);

function inRange(t: string | null | undefined, q: ReportQuery): boolean {
  if (!q.since && !q.until) return true;
  const d = day(t);
  if (!d) return false;
  return (!q.since || d >= q.since.slice(0, 10)) && (!q.until || d <= q.until.slice(0, 10));
}

const byEnd = (a: { ended?: string | null; project: string; seq: number }, b: { ended?: string | null; project: string; seq: number }) => {
  const x = a.ended ?? "";
  const y = b.ended ?? "";
  if (x !== y) return x < y ? -1 : 1;
  if (a.project !== b.project) return a.project < b.project ? -1 : 1;
  return a.seq - b.seq;
};

function lastTenBias(tasks: ReportTask[]): number | null {
  const r = tasks.filter((t) => ratio(t) !== null).slice(-10).map((t) => ratio(t)!);
  return round(median(r));
}

export function buildReport(all: MetricLine[], q: ReportQuery = {}): Report {
  const projects = q.projects?.length ? [...q.projects].sort() : [...new Set(all.map((l) => l.project))].sort();
  const lines = all.filter((l) => projects.includes(l.project));
  const notes: string[] = [];

  const facts = taskFacts(lines);
  const unmeasured = facts.filter((t) => t.id && typeof t.active_min !== "number").length;
  if (unmeasured) notes.push(`${unmeasured} task line(s) have no measured active time and are left out of the charts.`);
  const noEta = facts.filter((t) => finished(t) && !(typeof t.eta_h === "number" && t.eta_h > 0)).length;
  if (noEta) notes.push(`${noEta} finished task(s) have no ETA; they count in actual hours but not in accuracy.`);

  const tasks: ReportTask[] = facts
    .filter(finished)
    .filter((t) => inRange(t.ended, q))
    .sort(byEnd)
    .map((t) => {
      const actual_h = t.active_min / 60;
      const r = ratio(t);
      return { ...t, actual_h: round(actual_h), variance: r === null ? null : round(r - 1, 3), over_p90: typeof t.p90_h === "number" && actual_h > t.p90_h };
    });

  const accuracy: Report["accuracy"] = [];
  const window: number[] = [];
  for (const t of tasks) {
    const r = ratio(t);
    if (r === null) continue;
    window.push(r);
    if (window.length > 10) window.shift();
    accuracy.push({ project: t.project, id: t.id ?? `#${t.seq}`, ended: t.ended ?? null, ratio: round(r, 3)!, rolling_median: round(median(window), 3)! });
  }

  // Phases: from phase lines when the project logged them, else summed from tasks.
  const phaseLines = effectiveLines(lines.filter((l) => l.file === "phases"), "phases").filter((l) => typeof l.data.id === "string");
  const phases: ReportPhase[] = [];
  const keyed = new Map<string, ReportTask[]>();
  for (const t of tasks) {
    if (!t.phase) continue;
    const k = `${t.project}\u0000${t.phase}`;
    const list = keyed.get(k);
    if (list) list.push(t);
    else keyed.set(k, [t]);
  }
  const seen = new Set<string>();
  for (const l of phaseLines) {
    const d = l.data;
    const k = `${l.project}\u0000${d.id}`;
    // With a date filter, a phase shows when it finished in range or has tasks in range.
    if ((q.since || q.until) && !inRange(d.actual_finish as string | undefined, q) && !keyed.has(k)) continue;
    seen.add(k);
    const ts = keyed.get(k) ?? [];
    phases.push({
      project: l.project,
      id: d.id as string,
      planned_h: round(d.planned_h as number | undefined),
      actual_h: round(d.actual_h as number | undefined),
      source: "phase line",
      active_min: ts.reduce((s, t) => s + t.active_min, 0),
      blocked_min: typeof d.blocked_min === "number" ? d.blocked_min : ts.reduce((s, t) => s + (t.blocked_min ?? 0), 0),
      rework: typeof d.rework === "number" ? d.rework : ts.reduce((s, t) => s + (t.rework ?? 0), 0),
      tokens: typeof d.tokens === "number" ? d.tokens : sumOrNull(ts.map((t) => t.tokens)),
      tasks: ts.length || (typeof d.tasks === "number" ? d.tasks : Array.isArray(d.tasks) ? d.tasks.length : 0),
    });
  }
  for (const [k, ts] of keyed) {
    if (seen.has(k)) continue;
    const [project, id] = k.split("\u0000");
    phases.push({
      project,
      id,
      planned_h: round(ts.reduce((s, t) => s + (t.eta_h ?? 0), 0)),
      actual_h: round(ts.reduce((s, t) => s + t.active_min, 0) / 60),
      source: "tasks",
      active_min: ts.reduce((s, t) => s + t.active_min, 0),
      blocked_min: ts.reduce((s, t) => s + (t.blocked_min ?? 0), 0),
      rework: ts.reduce((s, t) => s + (t.rework ?? 0), 0),
      tokens: sumOrNull(ts.map((t) => t.tokens)),
      tasks: ts.length,
    });
  }
  if ((q.since || q.until) && phases.some((p) => p.source === "phase line")) {
    notes.push("With a date filter, a phase's planned and actual hours come from its phase line (the whole phase); active, blocked and rework count only its tasks in range.");
  }
  phases.sort((a, b) => (a.project !== b.project ? (a.project < b.project ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const forecasts = effectiveLines(lines.filter((l) => l.file === "forecasts"), "forecasts")
    .map((l): Record<string, any> & { project: string; seq: number } => ({ ...(l.data as Record<string, any>), project: l.project, seq: l.seq }))
    .filter((f) => typeof f.at === "string")
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.project < b.project ? -1 : a.project > b.project ? 1 : a.seq - b.seq));
  const warnings = forecasts
    .filter((f) => f.type === "warning" && inRange(f.at, q))
    .map((f) => ({ project: f.project, at: f.at, scope: f.scope ?? null, eta_h: f.eta_h ?? null, finish: f.finish ?? null, reason: typeof f.reason === "string" ? f.reason : null }));

  let burnup: Report["burnup"] = null;
  let finish: string | null = null;
  let finishP90: string | null = null;
  let expected: string | null = null;
  if (projects.length === 1) {
    // The latest plan or re-forecast sets the finish; a warning only when nothing else has one.
    // Project-wide lines (no scope, "project", or the project id) win over phase or task lines.
    const dated = forecasts.filter((f) => typeof f.finish === "string");
    const projectWide = dated.filter((f) => f.scope === undefined || f.scope === "project" || f.scope === projects[0]);
    const withFinish = projectWide.length ? projectWide : dated;
    const latest = withFinish.filter((f) => f.type !== "warning").at(-1) ?? withFinish.at(-1);
    finish = latest?.finish ?? null;
    finishP90 = latest?.finish_p90 ?? null;
    expected = withFinish.find((f) => f.type === "plan")?.finish ?? null;
    const points: { date: string; planned_h: number; actual_h: number }[] = [];
    let p = 0;
    let a = 0;
    for (const t of tasks) {
      p += t.eta_h ?? 0;
      a += t.active_min / 60;
      const d = day(t.ended) ?? "unknown";
      if (points.length && points[points.length - 1].date === d) points[points.length - 1] = { date: d, planned_h: round(p)!, actual_h: round(a)! };
      else points.push({ date: d, planned_h: round(p)!, actual_h: round(a)! });
    }
    burnup = { points, finish, finish_p90: finishP90, target: expected };
  }

  const comparison: ProjectRow[] = projects.map((project) => {
    const ts = tasks.filter((t) => t.project === project);
    const rated = ts.filter((t) => typeof t.eta_h === "number" && t.eta_h > 0);
    const p90s = ts.filter((t) => typeof t.p90_h === "number");
    return {
      project,
      tasks: ts.length,
      planned_h: round(ts.reduce((s, t) => s + (t.eta_h ?? 0), 0))!,
      actual_h: round(ts.reduce((s, t) => s + t.active_min, 0) / 60)!,
      within_eta: share(rated.filter((t) => t.active_min <= t.eta_h! * 60).length, rated.length),
      within_p90: share(p90s.filter((t) => !t.over_p90).length, p90s.length),
      bias: lastTenBias(ts),
      blocked_min: ts.reduce((s, t) => s + (t.blocked_min ?? 0), 0),
      rework: ts.reduce((s, t) => s + (t.rework ?? 0), 0),
      last_end: ts.at(-1)?.ended ?? null,
    };
  });

  const rated = tasks.filter((t) => typeof t.eta_h === "number" && t.eta_h > 0);
  const p90s = tasks.filter((t) => typeof t.p90_h === "number");
  return {
    query: { projects, since: q.since ?? null, until: q.until ?? null },
    tiles: {
      tasks_done: tasks.length,
      planned_h: round(tasks.reduce((s, t) => s + (t.eta_h ?? 0), 0))!,
      actual_h: round(tasks.reduce((s, t) => s + t.active_min, 0) / 60)!,
      within_eta: share(rated.filter((t) => t.active_min <= t.eta_h! * 60).length, rated.length),
      within_p90: share(p90s.filter((t) => !t.over_p90).length, p90s.length),
      bias: lastTenBias(tasks),
      forecast_finish: finish,
      forecast_finish_p90: finishP90,
      expected_finish: expected,
      warnings: warnings.length,
    },
    tasks,
    accuracy,
    phases,
    burnup,
    tokens_measured: tasks.some((t) => typeof t.tokens === "number") || phases.some((p) => p.tokens !== null),
    comparison,
    warnings,
    notes,
  };
}

function sumOrNull(v: (number | undefined | null)[]): number | null {
  const n = v.filter((x): x is number => typeof x === "number");
  return n.length ? n.reduce((a, b) => a + b, 0) : null;
}

// ---- markdown (the text form; also what the MCP tool returns) ----

const pct = (v: number | null) => (v === null ? "n/a" : `${Math.round(v * 100)}%`);
const num = (v: number | null | undefined) => (v === null || v === undefined ? "not measured" : String(v));
const cell = (v: unknown) => String(v ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ");

function table(head: string[], rows: unknown[][]): string {
  if (!rows.length) return "_No data._\n";
  return `| ${head.join(" | ")} |\n| ${head.map(() => "---").join(" | ")} |\n${rows.map((r) => `| ${r.map(cell).join(" | ")} |`).join("\n")}\n`;
}

export function reportMarkdown(r: Report): string {
  const t = r.tiles;
  const scope = `${r.query.projects.length} project(s): ${r.query.projects.join(", ") || "none"}${r.query.since ? `, since ${r.query.since}` : ""}${r.query.until ? `, until ${r.query.until}` : ""}`;
  const out: string[] = [];
  out.push(`# Cross-project metrics report\n\n${scope}\n`);
  out.push("## Summary\n");
  out.push(
    table(
      ["Tasks done", "Planned h", "Actual h", "Within ETA", "Within P90", "Bias", "Forecast finish", "Warnings"],
      [[t.tasks_done, t.planned_h, t.actual_h, pct(t.within_eta), pct(t.within_p90), num(t.bias), t.forecast_finish ? `${t.forecast_finish} (P90 ${t.forecast_finish_p90 ?? "n/a"}; planned ${t.expected_finish ?? "n/a"})` : "n/a", t.warnings]],
    ),
  );
  out.push("## Per-project comparison\n");
  out.push(
    table(
      ["Project", "Tasks", "Planned h", "Actual h", "Within ETA", "Within P90", "Bias", "Blocked min", "Rework", "Last task"],
      r.comparison.map((p) => [p.project, p.tasks, p.planned_h, p.actual_h, pct(p.within_eta), pct(p.within_p90), num(p.bias), p.blocked_min, p.rework, day(p.last_end) ?? ""]),
    ),
  );
  out.push("## 1. ETA vs actual per task\n");
  out.push(
    table(
      ["Project", "Task", "Size", "Kind", "ETA h", "P90 h", "Actual h", "Variance", "Blocked min", "Rework", "Outcome"],
      r.tasks.map((x) => [x.project, x.id ?? `#${x.seq}`, x.size ?? "unknown", x.kind ?? "unknown", num(x.eta_h), num(x.p90_h), num(x.actual_h), x.variance === null ? "n/a" : `${x.variance > 0 ? "+" : ""}${Math.round(x.variance * 100)}%${x.over_p90 ? " (over P90)" : ""}`, num(x.blocked_min), num(x.rework), x.outcome ?? ""]),
    ),
  );
  out.push("## 2. Estimate accuracy over time\n");
  out.push(table(["Ended", "Project", "Task", "Actual / ETA", "Rolling median (10)"], r.accuracy.map((a) => [day(a.ended) ?? "", a.project, a.id, a.ratio, a.rolling_median])));
  out.push("## 3. Planned vs actual by phase\n");
  out.push(table(["Project", "Phase", "Planned h", "Actual h", "Tasks", "Source"], r.phases.map((p) => [p.project, p.id, num(p.planned_h), num(p.actual_h), p.tasks, p.source])));
  out.push("## 4. Burn-up\n");
  if (!r.burnup) out.push("_Choose one project to see its burn-up._\n");
  else {
    out.push(`Forecast finish: ${r.burnup.finish ?? "n/a"} · P90 finish: ${r.burnup.finish_p90 ?? "n/a"} · planned finish: ${r.burnup.target ?? "n/a"}\n\n`);
    out.push(table(["Date", "Cumulative planned h", "Cumulative actual h"], r.burnup.points.map((p) => [p.date, p.planned_h, p.actual_h])));
  }
  out.push("## 5. Where time went\n");
  out.push(table(["Project", "Phase", "Active min", "Blocked min", "Rework"], r.phases.map((p) => [p.project, p.id, p.active_min, p.blocked_min, p.rework])));
  out.push("## 6. Tokens\n");
  if (!r.tokens_measured) out.push("_Tokens not measured._\n");
  else out.push(table(["Project", "Phase", "Tokens"], r.phases.map((p) => [p.project, p.id, num(p.tokens)])));
  out.push("## Warnings\n");
  out.push(table(["When", "Project", "Scope", "ETA h", "Finish", "Reason"], r.warnings.map((w) => [w.at, w.project, w.scope ?? "", num(w.eta_h), w.finish ?? "", w.reason ?? ""])));
  out.push("## Data notes\n");
  out.push(r.notes.length ? `${r.notes.map((n) => `- ${n}`).join("\n")}\n` : "_None._\n");
  return out.join("\n");
}
