// Copyright (c) 2026 OneVector LLC
// SPDX-License-Identifier: MIT
//
// `agenttaskservice metrics sync`: push a project's committed metrics files to the shared store.
// The repo is the source of truth. The store says what it already has; every later line is sent,
// and docs/metrics/sync.json records what the store acknowledged. A store that is down never
// blocks the work: nothing is lost, the next sync sends the missing lines.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { METRIC_FILES, sanitizeLine, type MaxSeq, type MetricFile } from "../metrics.js";
import { getJson, Refused, Unreachable, type Conn } from "./api.js";
import { connect } from "./conn.js";
import { normaliseProjectId } from "./project.js";
import { redact } from "./token.js";

type Out = (s: string) => void;
type Env = Record<string, string | undefined>;

/** Lines per request, and the request size we aim under (the server's default limit is 1 MB). */
const CHUNK_LINES = 500;
const CHUNK_BYTES = 256 * 1024;

export const METRICS_USAGE = `  metrics sync [--dir D] [--project P] [--dry-run]
                                Push docs/metrics lines the shared store does not have yet
  metrics status [--project P]  What the store has for this project
  metrics calibration --size S [--kind K] [--exclude-project P]
                                Cross-project median and P90 for a size and kind`;

function gitRoot(cwd: string): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The project id: `- metrics_project: <id>` in docs/conventions.md, else the repo's folder name. */
export function metricsProject(root: string): string {
  const conv = join(root, "docs", "conventions.md");
  if (existsSync(conv)) {
    const m = /^\s*[-*]?\s*metrics_project:\s*`?([^`\s]+)`?\s*$/m.exec(readFileSync(conv, "utf8"));
    if (m) return normaliseProjectId(m[1]);
  }
  return normaliseProjectId(basename(resolve(root)));
}

export interface FileLines {
  /** Lines by seq (1 = the file's first line). */
  lines: { seq: number; value: Record<string, unknown> }[];
  /** Line numbers that are not a JSON object; skipped. */
  bad: number[];
  /** Number of lines in the file. */
  total: number;
}

export function readMetricsFile(path: string): FileLines {
  if (!existsSync(path)) return { lines: [], bad: [], total: 0 };
  const text = readFileSync(path, "utf8");
  const raw = text.split(/\r?\n/);
  if (raw.length && raw[raw.length - 1] === "") raw.pop();
  const out: FileLines = { lines: [], bad: [], total: raw.length };
  raw.forEach((l, i) => {
    if (!l.trim()) return;
    try {
      const v = JSON.parse(l);
      if (typeof v === "object" && v !== null && !Array.isArray(v)) out.lines.push({ seq: i + 1, value: v });
      else out.bad.push(i + 1);
    } catch {
      out.bad.push(i + 1);
    }
  });
  return out;
}

async function postJson(conn: Conn, path: string, body: unknown): Promise<any> {
  let res: Response;
  try {
    res = await fetch(`${conn.url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${conn.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(conn.timeoutMs ?? 15_000),
    });
  } catch (e) {
    throw new Unreachable(redact(e instanceof Error ? e.message : String(e), conn.token));
  }
  if (res.status >= 500) throw new Unreachable(`server error ${res.status}`);
  const reply = await res.json().catch(() => ({}));
  if (!res.ok) throw new Refused(reply.message ?? `HTTP ${res.status}`, reply.error);
  return reply;
}

/** Split lines into requests that stay under the line and byte limits. */
export function chunks<T>(items: T[], size: (t: T) => number): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let bytes = 0;
  for (const it of items) {
    const b = size(it);
    if (cur.length && (cur.length >= CHUNK_LINES || bytes + b > CHUNK_BYTES)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(it);
    bytes += b;
  }
  if (cur.length) out.push(cur);
  return out;
}

function writeSync(dir: string, project: string, seqs: MaxSeq): boolean {
  const file = join(dir, "sync.json");
  const text = `${JSON.stringify({ project, acknowledged: seqs }, null, 2)}\n`;
  if (existsSync(file) && readFileSync(file, "utf8") === text) return false;
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
  return true;
}

export interface SyncOptions {
  cwd: string;
  dir?: string;
  project?: string;
  dryRun?: boolean;
  conn?: Conn;
}

/** Exit codes: 0 synced (or nothing to do), 1 refused or not set up, 2 store unreachable (try again later). */
export async function syncMetrics(opts: SyncOptions, out: Out, env: Env = process.env): Promise<number> {
  const root = gitRoot(opts.cwd) ?? opts.cwd;
  const dir = resolve(opts.cwd, opts.dir ?? join(root, "docs", "metrics"));
  const project = opts.project ? normaliseProjectId(opts.project) : metricsProject(root);
  const files = Object.fromEntries(METRIC_FILES.map((f) => [f, readMetricsFile(join(dir, `${f}.jsonl`))])) as Record<MetricFile, FileLines>;
  for (const f of METRIC_FILES) {
    if (files[f].bad.length) out(`warning: ${f}.jsonl line(s) ${files[f].bad.join(", ")} are not JSON objects; skipped`);
  }
  if (METRIC_FILES.every((f) => files[f].total === 0)) {
    out(`metrics: no metrics files in ${dir}; nothing to push.`);
    return 0;
  }

  let conn: Conn | undefined;
  try {
    conn = opts.conn ?? connect(env, 15_000);
  } catch (e) {
    out(`metrics: ${e instanceof Error ? e.message : e}`);
    return 1;
  }
  if (!conn) {
    out("metrics: not set up on this machine (run `agenttaskservice init`); nothing pushed.");
    return 1;
  }

  let status: { max_seq: MaxSeq; send_titles: boolean };
  try {
    status = await getJson(conn, `/v1/metrics/status?project=${encodeURIComponent(project)}`);
  } catch (e) {
    return failed(e, out, project);
  }

  const acked: MaxSeq = { ...status.max_seq };
  let sent = 0;
  for (const f of METRIC_FILES) {
    const pending = files[f].lines.filter((l) => l.seq > status.max_seq[f]);
    if (files[f].total < status.max_seq[f]) {
      out(`warning: the store has ${f} up to line ${status.max_seq[f]}, but ${f}.jsonl has ${files[f].total} lines. Metrics files are append-only; if history was rewritten, ask the server owner to run \`metrics reset ${project}\`.`);
    }
    if (!pending.length) continue;
    // Strip before sending, so nothing outside the allowed fields leaves the machine.
    const lines = pending.map((l) => ({ ...sanitizeLine(f, l.value, status.send_titles).data, seq: l.seq }));
    if (opts.dryRun) {
      out(`would push ${lines.length} ${f} line(s): seq ${lines[0].seq} to ${lines[lines.length - 1].seq}`);
      continue;
    }
    for (const batch of chunks(lines, (l) => Buffer.byteLength(JSON.stringify(l)))) {
      let r: any;
      try {
        r = await postJson(conn, "/v1/metrics/push", { project, file: f, lines: batch });
      } catch (e) {
        if (sent) writeSync(dir, project, Object.fromEntries(METRIC_FILES.map((m) => [m, Math.min(acked[m], files[m].total)])) as MaxSeq);
        return failed(e, out, project, sent);
      }
      sent += r.stored;
      Object.assign(acked, r.max_seq);
      if (r.conflicts?.length) out(`warning: the store already had ${f} line(s) ${r.conflicts.join(", ")} with different content; kept its copy. Correct a past line with a new line ("corrects"), never by editing it.`);
      if (r.rejected?.length) out(`warning: ${r.rejected.length} ${f} line(s) refused: ${r.rejected[0].reason}`);
    }
  }
  if (opts.dryRun) return 0;
  // Record only what this repo's files hold, even if the store has more (a rewritten file, or another clone).
  for (const f of METRIC_FILES) acked[f] = Math.min(acked[f], files[f].total);
  const changed = writeSync(dir, project, acked);
  out(`metrics: ${project} synced, ${sent} new line(s) (tasks ${acked.tasks}, forecasts ${acked.forecasts}, phases ${acked.phases})${changed ? "; commit docs/metrics/sync.json" : ""}.`);
  return 0;
}

function failed(e: unknown, out: Out, project: string, sent = 0): number {
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof Unreachable) {
    out(`metrics: store unreachable (${msg}); ${sent ? `${sent} line(s) pushed, ` : ""}the rest stays in the repo and the next sync sends it. Carry on.`);
    return 2;
  }
  out(`metrics: the store refused the push for ${project}: ${msg}`);
  return 1;
}

export async function runMetrics(argv: string[], out: Out, env: Env = process.env, cwd = process.cwd()): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      dir: { type: "string" },
      project: { type: "string" },
      "dry-run": { type: "boolean" },
      size: { type: "string" },
      kind: { type: "string" },
      "exclude-project": { type: "string" },
    },
  });
  const [sub] = positionals;
  if (sub === "sync") return syncMetrics({ cwd, dir: values.dir, project: values.project, dryRun: values["dry-run"] }, out, env);

  if (sub === "status" || sub === "calibration") {
    let conn: Conn | undefined;
    try {
      conn = connect(env, 10_000);
    } catch (e) {
      out(`metrics: ${e instanceof Error ? e.message : e}`);
      return 1;
    }
    if (!conn) {
      out("metrics: not set up on this machine (run `agenttaskservice init`).");
      return 1;
    }
    let path: string;
    if (sub === "status") {
      const project = values.project ? normaliseProjectId(values.project) : metricsProject(gitRoot(cwd) ?? cwd);
      path = `/v1/metrics/status?project=${encodeURIComponent(project)}`;
    } else {
      const q = new URLSearchParams();
      if (values.size) q.set("size", values.size);
      if (values.kind) q.set("kind", values.kind);
      if (values["exclude-project"]) q.set("exclude_project", values["exclude-project"]);
      path = `/v1/metrics/calibration?${q}`;
    }
    try {
      out(JSON.stringify(await getJson(conn, path), null, 2));
      return 0;
    } catch (e) {
      out(`metrics: ${e instanceof Error ? e.message : e}`);
      return e instanceof Unreachable ? 2 : 1;
    }
  }
  out(METRICS_USAGE);
  return 1;
}
