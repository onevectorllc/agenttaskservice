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
