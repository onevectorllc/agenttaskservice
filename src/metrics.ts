// Copyright (c) 2026 OneVector LLC
// SPDX-License-Identifier: MIT
//
// Shared delivery metrics: projects push the lines of their committed metrics files
// (tasks, forecasts, phases) so estimates and reports can draw on every project's history.
// The repos stay the source of truth; this is a copy that can be rebuilt from them.
// Only numbers, ids, sizes, kinds and times are stored. Free text (titles, notes, reasons)
// is kept only for a project the server owner has opted in.
import type { DB } from "./db.js";
import { PROJECT_ID, TaskError } from "./store.js";

export const METRIC_FILES = ["tasks", "forecasts", "phases"] as const;
export type MetricFile = (typeof METRIC_FILES)[number];

/** The most lines one push may carry. A larger history is sent in several pushes. */
export const MAX_LINES_PER_PUSH = 1000;
/** The most lines one project's file may hold, which bounds the cost of a report. */
export const MAX_LINES_PER_FILE = 50_000;
const MAX_LINE_BYTES = 4096;
const MAX_TEXT = 500;

type Kind = "id" | "ref" | "size" | "kind" | "outcome" | "confidence" | "ftype" | "time" | "number" | "int" | "count_or_ids" | "text";

/** Ids of tasks, phases and scopes: short, no spaces, slashes or other punctuation that would let a path or a sentence through. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/;
const TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2}))?$/;
/** Fixed vocabularies. Values are matched without regard to case and stored as written here. */
const ENUMS: Record<"size" | "kind" | "outcome" | "confidence" | "ftype", string[]> = {
  size: ["XS", "S", "M", "L", "XL"],
  kind: ["feature", "bug", "CR", "refactor", "docs", "test", "ops"],
  outcome: ["done", "abandoned", "split", "cancelled", "rejected"],
  confidence: ["high", "medium", "low"],
  ftype: ["plan", "reforecast", "warning"],
};

/** The fields each file may send (the plugin's C2 list), with their types. `text` fields need the opt-in. */
const FIELDS: Record<MetricFile, Record<string, Kind>> = {
  tasks: {
    id: "id",
    phase: "id",
    size: "size",
    kind: "kind",
    eta_h: "number",
    p90_h: "number",
    started: "time",
    ended: "time",
    blocked_min: "number",
    active_min: "number",
    rework: "int",
    outcome: "outcome",
    bias: "number",
    confidence: "confidence",
    tokens: "number",
    corrects: "id",
    title: "text",
    note: "text",
  },
  forecasts: {
    at: "time",
    scope: "id",
    type: "ftype",
    eta_h: "number",
    p90_h: "number",
    finish: "time",
    finish_p90: "time",
    corrects: "ref",
    reason: "text",
  },
  phases: {
    id: "id",
    planned_h: "number",
    actual_h: "number",
    tasks: "count_or_ids",
    over_p90: "count_or_ids",
    blocked_min: "number",
    rework: "int",
    tokens: "number",
    bias_after: "number",
    planned_finish: "time",
    actual_finish: "time",
    corrects: "id",
    title: "text",
    note: "text",
  },
};

/** A real calendar date, and with a time of day an explicit zone (Z or an offset). */
export function validTime(v: string): boolean {
  const m = TIME.exec(v);
  if (!m) return false;
  const [, y, mo, d, hh, mm, ss] = m;
  const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (date.getUTCFullYear() !== Number(y) || date.getUTCMonth() !== Number(mo) - 1 || date.getUTCDate() !== Number(d)) return false;
  if (hh !== undefined && (Number(hh) > 23 || Number(mm) > 59 || (ss !== undefined && Number(ss) > 59))) return false;
  return Number.isFinite(Date.parse(hh === undefined ? `${y}-${mo}-${d}T00:00:00Z` : v.replace(" ", "T")));
}

/** The stored value, or undefined when the value is not allowed for this kind of field. */
function accept(kind: Kind, v: unknown): unknown {
  if (v === null) return kind === "id" || kind === "ref" || kind === "text" || kind === "ftype" ? undefined : null;
  switch (kind) {
    case "id":
      return typeof v === "string" && ID.test(v) ? v : undefined;
    case "ref":
      return typeof v === "string" && (ID.test(v) || validTime(v)) ? v : undefined;
    case "size":
    case "kind":
    case "outcome":
    case "confidence":
    case "ftype":
      return typeof v === "string" ? ENUMS[kind].find((e) => e.toLowerCase() === v.toLowerCase()) : undefined;
    case "time":
      return typeof v === "string" && validTime(v) ? v : undefined;
    case "number":
      return typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e12 ? v : undefined;
    case "int":
      return typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1e9 ? v : undefined;
    case "count_or_ids":
      return (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1e9) ||
        (Array.isArray(v) && v.length <= 500 && v.every((x) => typeof x === "string" && ID.test(x)))
        ? v
        : undefined;
    case "text":
      return typeof v === "string" && v.length <= MAX_TEXT ? v : undefined;
  }
}

export type MaxSeq = Record<MetricFile, number>;

export interface PushResult {
  project: string;
  file: MetricFile;
  /** Lines stored by this push. */
  stored: number;
  /** Lines the store already had with the same content. */
  duplicates: number;
  /** Seqs the store already had with different content. The stored copy is kept; fix it with a `corrects` line. */
  conflicts: number[];
  /** Lines that could not be stored at all (no valid seq, or not an object). */
  rejected: { index: number; reason: string }[];
  /** Fields that were not stored: outside the allowed list, free text without the opt-in, or an invalid value. */
  dropped_fields: string[];
  max_seq: MaxSeq;
}

export interface MetricsStatus {
  project: string;
  max_seq: MaxSeq;
  lines: Record<MetricFile, number>;
  send_titles: boolean;
}

export interface MetricLine {
  project: string;
  file: MetricFile;
  seq: number;
  data: Record<string, unknown>;
}

/** Stable JSON: keys sorted, so the same line always compares equal. */
function canonical(o: Record<string, unknown>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

/** Keep only the allowed, well-typed fields of one line. Exported for the client, which strips before sending. */
export function sanitizeLine(file: MetricFile, line: Record<string, unknown>, sendTitles: boolean): { data: Record<string, unknown>; dropped: string[] } {
  const allowed = FIELDS[file];
  const data: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(line)) {
    if (k === "seq") continue;
    const kind = allowed[k];
    const value = kind && (kind !== "text" || sendTitles) ? accept(kind, v) : undefined;
    if (value === undefined) {
      dropped.push(k);
      continue;
    }
    data[k] = value;
  }
  return { data, dropped };
}

export function isMetricFile(f: unknown): f is MetricFile {
  return typeof f === "string" && (METRIC_FILES as readonly string[]).includes(f);
}

function checkProject(project: string): void {
  if (typeof project !== "string" || !PROJECT_ID.test(project)) {
    throw new TaskError("invalid", `Project id must match ${PROJECT_ID} (lowercase letters, digits, . _ -)`);
  }
}

export interface MetricsOptions {
  now?: () => Date;
}

export class Metrics {
  private now: () => Date;

  constructor(
    private db: DB,
    opts: MetricsOptions = {},
  ) {
    this.now = opts.now ?? (() => new Date());
  }

  sendTitles(project: string): boolean {
    const r = this.db.prepare("SELECT send_titles FROM metrics_projects WHERE project = ?").get(project) as { send_titles: number } | undefined;
    return r?.send_titles === 1;
  }

  /** Server owner's switch: keep titles, notes and reasons for this project. Off by default. */
  setSendTitles(project: string, on: boolean): { stripped: number } {
    checkProject(project);
    let stripped = 0;
    this.db.transaction(() => {
      this.db
        .prepare("INSERT INTO metrics_projects (project, send_titles) VALUES (?, ?) ON CONFLICT(project) DO UPDATE SET send_titles = excluded.send_titles")
        .run(project, on ? 1 : 0);
      if (on) return;
      // Opting out also removes the text already stored.
      const rows = this.db.prepare("SELECT file, seq, data FROM metrics_lines WHERE project = ?").all(project) as { file: MetricFile; seq: number; data: string }[];
      const upd = this.db.prepare("UPDATE metrics_lines SET data = ? WHERE project = ? AND file = ? AND seq = ?");
      for (const r of rows) {
        const { data, dropped } = sanitizeLine(r.file, JSON.parse(r.data) as Record<string, unknown>, false);
        if (dropped.length) {
          upd.run(canonical(data), project, r.file, r.seq);
          stripped++;
        }
      }
    })();
    return { stripped };
  }

  maxSeq(project: string): MaxSeq {
    const out: MaxSeq = { tasks: 0, forecasts: 0, phases: 0 };
    const rows = this.db.prepare("SELECT file, MAX(seq) AS m FROM metrics_lines WHERE project = ? GROUP BY file").all(project) as {
      file: MetricFile;
      m: number;
    }[];
    for (const r of rows) out[r.file] = r.m;
    return out;
  }

  /** Store lines; a (project, file, seq) the store already has is never changed. */
  push(actor: string, project: string, file: string, lines: unknown): PushResult {
    checkProject(project);
    if (!isMetricFile(file)) throw new TaskError("invalid", `file must be one of ${METRIC_FILES.join(", ")}`);
    if (!Array.isArray(lines)) throw new TaskError("invalid", "lines must be an array");
    if (lines.length > MAX_LINES_PER_PUSH) throw new TaskError("invalid", `At most ${MAX_LINES_PER_PUSH} lines per push; send the rest in another push`);
    const titles = this.sendTitles(project);
    const result: PushResult = { project, file, stored: 0, duplicates: 0, conflicts: [], rejected: [], dropped_fields: [], max_seq: this.maxSeq(project) };
    const dropped = new Set<string>();
    const get = this.db.prepare("SELECT data FROM metrics_lines WHERE project = ? AND file = ? AND seq = ?");
    const put = this.db.prepare("INSERT INTO metrics_lines (project, file, seq, data, received_at, pushed_by) VALUES (?, ?, ?, ?, ?, ?)");
    const at = this.now().toISOString();
    let count = (this.db.prepare("SELECT COUNT(*) AS n FROM metrics_lines WHERE project = ? AND file = ?").get(project, file) as { n: number }).n;
    this.db.transaction(() => {
      lines.forEach((raw, index) => {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
          result.rejected.push({ index, reason: "not an object" });
          return;
        }
        const line = raw as Record<string, unknown>;
        const seq = line.seq;
        if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1 || seq > 1e9) {
          result.rejected.push({ index, reason: "seq must be a whole number from 1 (the line's number in its file)" });
          return;
        }
        const { data, dropped: d } = sanitizeLine(file, line, titles);
        for (const k of d) dropped.add(k);
        const text = canonical(data);
        if (Buffer.byteLength(text) > MAX_LINE_BYTES) {
          result.rejected.push({ index, reason: `line is over ${MAX_LINE_BYTES} bytes` });
          return;
        }
        const have = get.get(project, file, seq) as { data: string } | undefined;
        if (have) {
          if (have.data === text) result.duplicates++;
          else result.conflicts.push(seq);
          return;
        }
        if (count >= MAX_LINES_PER_FILE) {
          result.rejected.push({ index, reason: `the store keeps at most ${MAX_LINES_PER_FILE} ${file} lines per project` });
          return;
        }
        put.run(project, file, seq, text, at, actor);
        count++;
        result.stored++;
      });
    })();
    result.dropped_fields = [...dropped].sort();
    result.max_seq = this.maxSeq(project);
    return result;
  }

  status(project: string): MetricsStatus {
    checkProject(project);
    const lines: Record<MetricFile, number> = { tasks: 0, forecasts: 0, phases: 0 };
    const rows = this.db.prepare("SELECT file, COUNT(*) AS n FROM metrics_lines WHERE project = ? GROUP BY file").all(project) as {
      file: MetricFile;
      n: number;
    }[];
    for (const r of rows) lines[r.file] = r.n;
    return { project, max_seq: this.maxSeq(project), lines, send_titles: this.sendTitles(project) };
  }

  /** Projects that have pushed anything, with line counts and the last push time. */
  listProjects(): { project: string; lines: number; last_push: string }[] {
    return this.db
      .prepare("SELECT project, COUNT(*) AS lines, MAX(received_at) AS last_push FROM metrics_lines GROUP BY project ORDER BY project")
      .all() as { project: string; lines: number; last_push: string }[];
  }

  /** Forget a project's lines so it can push its whole history again (the repo is the source of truth). */
  reset(project: string): number {
    checkProject(project);
    return this.db.prepare("DELETE FROM metrics_lines WHERE project = ?").run(project).changes;
  }

  calibration(q: CalibrationQuery): Calibration {
    const size = accept("size", q.size) as string | undefined;
    if (!size) throw new TaskError("invalid", `size is required: one of ${ENUMS.size.join(", ")}`);
    const kind = q.kind === undefined ? undefined : (accept("kind", q.kind) as string | undefined);
    if (q.kind !== undefined && !kind) throw new TaskError("invalid", `kind must be one of ${ENUMS.kind.join(", ")}`);
    return calibrate(this.lines(q.projects), { ...q, size, kind });
  }

  calibrationTable(opts: { exclude_project?: string; projects?: string[] } = {}) {
    return calibrationTable(this.lines(opts.projects), opts);
  }

  /** Every stored line, optionally for some projects only, in (project, file, seq) order. */
  lines(projects?: string[]): MetricLine[] {
    const rows = (
      projects && projects.length
        ? this.db
            .prepare(`SELECT project, file, seq, data FROM metrics_lines WHERE project IN (${projects.map(() => "?").join(",")}) ORDER BY project, file, seq`)
            .all(...projects)
        : this.db.prepare("SELECT project, file, seq, data FROM metrics_lines ORDER BY project, file, seq").all()
    ) as { project: string; file: MetricFile; seq: number; data: string }[];
    return rows.map((r) => ({ project: r.project, file: r.file, seq: r.seq, data: JSON.parse(r.data) as Record<string, unknown> }));
  }
}

// ---- calibration ----

/** A task line after corrections, with the project it came from. */
export interface TaskFact {
  project: string;
  seq: number;
  id?: string;
  phase?: string;
  size?: string;
  kind?: string;
  eta_h?: number;
  p90_h?: number;
  started?: string;
  ended?: string;
  blocked_min?: number;
  active_min?: number;
  rework?: number;
  outcome?: string;
  bias?: number;
  confidence?: string;
  tokens?: number;
  title?: string;
}

/** Outcomes that mean the work was not finished; their times say nothing about estimates. */
const UNFINISHED = new Set(["abandoned", "split", "cancelled", "rejected"]);

type Keyed = { project: string; seq: number; data: Record<string, unknown> };

/** Index key for a forecast's scope; no scope gets a value no id can take. */
const scopeKey = (scope: unknown) => (typeof scope === "string" ? scope : "\u0001");

/**
 * Apply corrections. A line with `corrects: X` replaces (not merges with) the line it corrects, keeping
 * that line's position: for tasks and phases X is the id; for forecasts X is the `at` of the corrected
 * line, which the replacement keeps. When several forecast lines share that `at`, the correction must
 * name a scope; a correction that matches nothing clearly stays a line of its own. For tasks and phases a later
 * line for the same id also replaces the earlier one. Other forecast lines are all kept, even when they
 * share an `at` (a plan writes one line per scope).
 */
export function effectiveLines(lines: Keyed[], file: MetricFile = "tasks"): Keyed[] {
  const sorted = [...lines].sort((a, b) => (a.project < b.project ? -1 : a.project > b.project ? 1 : a.seq - b.seq));
  const out: (Keyed | undefined)[] = [];
  const byId = new Map<string, number>();
  /** Forecast output indexes by project and `at`, so a correction finds its target in constant time. */
  const byAt = new Map<string, number[]>();
  for (const l of sorted) {
    const corrects = typeof l.data.corrects === "string" ? l.data.corrects : undefined;
    if (file === "forecasts") {
      const at = typeof l.data.at === "string" ? `${l.project}\u0000${l.data.at}` : undefined;
      if (corrects) {
        const scope = l.data.scope;
        const base = `${l.project}\u0000${corrects}`;
        const targets = (scope === undefined ? byAt.get(base) : byAt.get(`${base}\u0000${scopeKey(scope)}`)) ?? [];
        // Without a scope a correction is only clear when one line has that `at`; otherwise keep it as its own line.
        if (targets.length === 1 || (targets.length > 1 && scope !== undefined)) {
          const i = targets[targets.length - 1];
          const { corrects: _c, ...data } = l.data;
          // Keep what identifies the corrected line: its `at`, and its scope when the correction names none.
          const keep = out[i]!.data.scope === undefined || data.scope !== undefined ? {} : { scope: out[i]!.data.scope };
          out[i] = { project: l.project, seq: out[i]!.seq, data: { ...data, ...keep, at: corrects } };
          continue;
        }
      }
      if (at) {
        for (const k of [at, `${at}\u0000${scopeKey(l.data.scope)}`]) {
          const list = byAt.get(k);
          if (list) list.push(out.length);
          else byAt.set(k, [out.length]);
        }
      }
      out.push(l);
      continue;
    }
    const key = corrects ?? (typeof l.data.id === "string" ? l.data.id : undefined);
    if (!key) {
      out.push(l);
      continue;
    }
    const k = `${l.project}\u0000${key}`;
    const at = byId.get(k);
    const { corrects: _c, ...data } = l.data;
    const replaced: Keyed = { project: l.project, seq: at === undefined ? l.seq : out[at]!.seq, data: { ...data, id: key } };
    if (at === undefined) {
      byId.set(k, out.length);
      out.push(replaced);
    } else out[at] = replaced;
  }
  return out.filter((l): l is Keyed => l !== undefined);
}

export function taskFacts(lines: MetricLine[]): TaskFact[] {
  return effectiveLines(lines.filter((l) => l.file === "tasks")).map((l) => ({ project: l.project, seq: l.seq, ...(l.data as Omit<TaskFact, "project" | "seq">) }));
}

/** Finished with a measured active time: the tasks estimates learn from. */
export function finished(t: TaskFact): t is TaskFact & { active_min: number } {
  return typeof t.active_min === "number" && t.active_min >= 0 && !(t.outcome && UNFINISHED.has(t.outcome.toLowerCase()));
}

/** Percentile by linear interpolation between closest ranks (p in 0..1). */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export const median = (values: number[]) => percentile(values, 0.5);

const round = (v: number | null, d = 2) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);

/** Ratio actual / ETA for one task, or null when either is missing. */
export function ratio(t: TaskFact): number | null {
  return typeof t.active_min === "number" && typeof t.eta_h === "number" && t.eta_h > 0 ? t.active_min / (t.eta_h * 60) : null;
}

/** Median of actual / ETA over the last `window` finished tasks (by end time). */
export function bias(tasks: TaskFact[], window = 10): { bias: number | null; n: number } {
  const rated = tasks
    .filter(finished)
    .filter((t) => ratio(t) !== null)
    .sort((a, b) => ((a.ended ?? "") < (b.ended ?? "") ? -1 : (a.ended ?? "") > (b.ended ?? "") ? 1 : 0))
    .slice(-window);
  return { bias: round(median(rated.map((t) => ratio(t)!))), n: rated.length };
}

export interface CalibrationGroup {
  median_h: number | null;
  p90_h: number | null;
  n: number;
  /** Median actual / ETA of the group's last 10 finished tasks. */
  bias: number | null;
  /** Projects with at least one task in the group. */
  projects: number;
}

export interface Calibration extends CalibrationGroup {
  size: string;
  kind: string | null;
  /** What the numbers were matched on: size and kind, or size alone when fewer than 3 tasks share the kind. */
  matched_on: "size+kind" | "size" | "none";
  /** Median actual / ETA of the last 10 finished tasks of any size, across the projects counted. */
  overall_bias: number | null;
  /** Ready to record as the task's eta_basis. */
  eta_basis: string;
  by_project: ({ project: string } & Omit<CalibrationGroup, "projects">)[];
}

const MIN_SIMILAR = 3;

function group(tasks: (TaskFact & { active_min: number })[]): CalibrationGroup {
  const minutes = tasks.map((t) => t.active_min);
  return {
    median_h: round(median(minutes) === null ? null : median(minutes)! / 60),
    p90_h: round(percentile(minutes, 0.9) === null ? null : percentile(minutes, 0.9)! / 60),
    n: tasks.length,
    bias: bias(tasks).bias,
    projects: new Set(tasks.map((t) => t.project)).size,
  };
}

const same = (a: string | undefined, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

export interface CalibrationQuery {
  size: string;
  kind?: string;
  /** Leave one project out, usually the asker, so its own history is not counted twice. */
  exclude_project?: string;
  /** Only these projects (default: all). */
  projects?: string[];
}

/** Cross-project ETA and P90 for a size and kind, per the estimating rules: same size and kind, else same size. */
export function calibrate(lines: MetricLine[], q: CalibrationQuery): Calibration {
  const all = taskFacts(lines).filter((t) => t.project !== q.exclude_project && (!q.projects?.length || q.projects.includes(t.project)));
  const done = all.filter(finished);
  const bySize = done.filter((t) => same(t.size, q.size));
  const byKind = q.kind ? bySize.filter((t) => same(t.kind, q.kind!)) : bySize;
  let matched: Calibration["matched_on"] = q.kind ? "size+kind" : "size";
  let chosen = byKind;
  if (q.kind && byKind.length < MIN_SIMILAR && bySize.length > byKind.length) {
    matched = "size";
    chosen = bySize;
  }
  if (!chosen.length) matched = "none";
  const g = group(chosen);
  const perProject = [...new Set(chosen.map((t) => t.project))].sort().map((project) => {
    const { projects: _p, ...rest } = group(chosen.filter((t) => t.project === project));
    return { project, ...rest };
  });
  const what = matched === "size+kind" ? `${q.size} ${q.kind}` : `${q.size} tasks`;
  const overall = bias(done).bias;
  const basis =
    matched === "none"
      ? "starting guess (no cross-project history for this size)"
      : `cross-project median of ${g.n} ${what}${g.n < MIN_SIMILAR ? " (low confidence)" : ""}`;
  return { size: q.size, kind: q.kind ?? null, matched_on: matched, ...g, overall_bias: overall, eta_basis: basis, by_project: perProject };
}

/** Every size and kind seen, with its numbers: the calibration table across projects. */
export function calibrationTable(lines: MetricLine[], opts: { exclude_project?: string; projects?: string[] } = {}): ({ size: string; kind: string } & CalibrationGroup)[] {
  const done = taskFacts(lines)
    .filter((t) => t.project !== opts.exclude_project && (!opts.projects?.length || opts.projects.includes(t.project)))
    .filter(finished);
  const keys = new Map<string, { size: string; kind: string }>();
  for (const t of done) {
    const size = (t.size ?? "unknown").toUpperCase();
    const kind = (t.kind ?? "unknown").toLowerCase();
    keys.set(`${size}\u0000${kind}`, { size, kind });
  }
  return [...keys.values()]
    .sort((a, b) => (a.size + a.kind < b.size + b.kind ? -1 : 1))
    .map((k) => ({ ...k, ...group(done.filter((t) => (t.size ?? "unknown").toUpperCase() === k.size && (t.kind ?? "unknown").toLowerCase() === k.kind)) }));
}
