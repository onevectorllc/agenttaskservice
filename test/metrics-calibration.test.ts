// Copyright (c) 2026 OneVector LLC
// SPDX-License-Identifier: MIT
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chunks, metricsProject, readMetricsFile, syncMetrics } from "../src/client/metrics.js";
import { openDb } from "../src/db.js";
import { percentile } from "../src/metrics.js";
import { startServer } from "../src/server.js";
import { Store } from "../src/store.js";

let seqs: Record<string, number> = {};
/** A finished task line; active minutes and ETA hours are what calibration reads. */
const t = (project: string, size: string, kind: string, active_min: number, eta_h = 1, extra: Record<string, unknown> = {}) => {
  const seq = (seqs[project] = (seqs[project] ?? 0) + 1);
  return { seq, id: `T${seq}`, size, kind, eta_h, active_min, outcome: "done", ended: `2026-11-${String(seq).padStart(2, "0")}T12:00:00Z`, ...extra };
};

let store: Store;
beforeEach(() => {
  seqs = {};
  store = new Store(openDb(":memory:"));
});

describe("AC-34: calibration", () => {
  it("AC-34: percentile interpolates between ranks", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([5], 0.9)).toBe(5);
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 0.9)).toBeCloseTo(91);
  });

  it("AC-34: median, P90, n, bias and projects for a size and kind across projects", () => {
    store.metrics.push("l", "a", "tasks", [t("a", "M", "feature", 60), t("a", "M", "feature", 120), t("a", "S", "bug", 30, 0.5)]);
    store.metrics.push("l", "b", "tasks", [t("b", "M", "feature", 180, 2), t("b", "M", "bug", 600)]);
    const c = store.metrics.calibration({ size: "M", kind: "feature" });
    expect(c).toMatchObject({ matched_on: "size+kind", n: 3, median_h: 2, p90_h: 2.8, projects: 2, eta_basis: "cross-project median of 3 M feature" });
    // ratios: 1, 2, 1.5 -> median 1.5
    expect(c.bias).toBe(1.5);
    expect(c.by_project).toEqual([
      { project: "a", median_h: 1.5, p90_h: 1.9, n: 2, bias: 1.5 },
      { project: "b", median_h: 3, p90_h: 3, n: 1, bias: 1.5 },
    ]);
    // overall bias over all finished tasks: 1, 2, 1, 1.5, 10 -> 1.5
    expect(c.overall_bias).toBe(1.5);
  });

  it("AC-34: size and kind match ignores case", () => {
    store.metrics.push("l", "a", "tasks", [t("a", "m", "Feature", 60), t("a", "M", "feature", 60), t("a", "M", "FEATURE", 60)]);
    expect(store.metrics.calibration({ size: "M", kind: "feature" }).n).toBe(3);
  });

  it("AC-34: falls back to the size alone when fewer than 3 share the kind", () => {
    store.metrics.push("l", "a", "tasks", [t("a", "M", "feature", 60), t("a", "M", "bug", 90), t("a", "M", "docs", 30)]);
    const c = store.metrics.calibration({ size: "M", kind: "feature" });
    expect(c).toMatchObject({ matched_on: "size", n: 3, median_h: 1, eta_basis: "cross-project median of 3 M tasks" });
  });

  it("AC-34: no history says so", () => {
    const c = store.metrics.calibration({ size: "L", kind: "feature" });
    expect(c).toMatchObject({ matched_on: "none", n: 0, median_h: null, p90_h: null, bias: null });
    expect(c.eta_basis).toMatch(/starting guess/);
  });

  it("AC-34: exclude_project leaves the asker out", () => {
    store.metrics.push("l", "a", "tasks", [t("a", "M", "feature", 60)]);
    store.metrics.push("l", "b", "tasks", [t("b", "M", "feature", 240)]);
    expect(store.metrics.calibration({ size: "M", kind: "feature", exclude_project: "a" })).toMatchObject({ n: 1, median_h: 4, projects: 1 });
  });

  it("AC-34: unfinished and unmeasured tasks do not count; a correction replaces the line it corrects", () => {
    store.metrics.push("l", "a", "tasks", [
      t("a", "M", "feature", 60),
      t("a", "M", "feature", 600, 1, { outcome: "abandoned" }),
      t("a", "M", "feature", 0, 1, { active_min: null }),
      t("a", "M", "feature", 999),
      { seq: 5, corrects: "T4", size: "M", kind: "feature", eta_h: 1, active_min: 90, outcome: "done" },
      { seq: 6, task: "P1", event: "merged" },
    ]);
    const c = store.metrics.calibration({ size: "M", kind: "feature" });
    expect(c.n).toBe(2);
    expect(c.median_h).toBe(1.25);
  });

  it("AC-34 (review B5): a correction replaces the line; fields it leaves out don't survive", async () => {
    const { taskFacts } = await import("../src/metrics.js");
    store.metrics.push("l", "a", "tasks", [
      { seq: 1, id: "T1", size: "M", kind: "feature", eta_h: 1, active_min: 60, outcome: "split", tokens: 999 },
      { seq: 2, id: "T2", size: "S", kind: "bug", eta_h: 1, active_min: 30, outcome: "done" },
      { seq: 3, corrects: "T1", size: "M", kind: "feature", eta_h: 1, active_min: 70, outcome: "done" },
    ]);
    const facts = taskFacts(store.metrics.lines(["a"]));
    expect(facts.map((f) => [f.id, f.seq, f.outcome, f.tokens])).toEqual([
      ["T1", 1, "done", undefined],
      ["T2", 2, "done", undefined],
    ]);
  });

  it("AC-34 (review B1): forecast lines sharing an at are all kept; a correction replaces only what it names", async () => {
    const { effectiveLines } = await import("../src/metrics.js");
    const at = "2026-11-01T10:00:00Z";
    store.metrics.push("l", "a", "forecasts", [
      { seq: 1, at, scope: "P1", type: "plan", finish: "2026-12-02" },
      { seq: 2, at, scope: "P2", type: "plan", finish: "2026-12-05" },
      { seq: 3, at, scope: "P2", type: "warning", finish: "2026-12-09" },
      { seq: 4, corrects: at, scope: "P1", type: "plan", finish: "2026-12-03" },
    ]);
    const lines = effectiveLines(store.metrics.lines(["a"]), "forecasts");
    expect(lines.map((l) => [l.seq, l.data.scope, l.data.type, l.data.finish])).toEqual([
      [1, "P1", "plan", "2026-12-03"],
      [2, "P2", "plan", "2026-12-05"],
      [3, "P2", "warning", "2026-12-09"],
    ]);
  });

  it("AC-34 (review R1-R3): a forecast correction keeps the original's at, needs a scope when lines share it, and is fast", async () => {
    const { effectiveLines } = await import("../src/metrics.js");
    const at = "2026-11-01T10:00:00Z";
    store.metrics.push("l", "a", "forecasts", [
      { seq: 1, at, scope: "P1", type: "plan", finish: "2026-12-02" },
      { seq: 2, at, scope: "P2", type: "plan", finish: "2026-12-05" },
      { seq: 3, at: "2026-11-25T10:00:00Z", corrects: at, scope: "P1", type: "plan", finish: "2026-12-03" },
      { seq: 4, at: "2026-11-26T10:00:00Z", corrects: at, type: "plan", finish: "2026-12-31" },
      { seq: 5, at: "2026-11-27T10:00:00Z", corrects: at, scope: "P1", type: "plan", finish: "2026-12-04" },
    ]);
    const lines = effectiveLines(store.metrics.lines(["a"]), "forecasts");
    expect(lines.map((l) => [l.seq, l.data.at, l.data.scope, l.data.finish])).toEqual([
      [1, at, "P1", "2026-12-04"],
      [2, at, "P2", "2026-12-05"],
      // No scope and two lines at that time: not clear which, so it stays its own line.
      [4, "2026-11-26T10:00:00Z", undefined, "2026-12-31"],
    ]);

    // A scope-less correction of the only line at that time keeps the line's scope.
    store.metrics.push("l", "c", "forecasts", [
      { seq: 1, at: "2026-11-05T00:00:00Z", scope: "P1", type: "plan", finish: "2026-11-20" },
      { seq: 2, at: "2026-11-06T00:00:00Z", corrects: "2026-11-05T00:00:00Z", type: "plan", finish: "2026-11-21" },
    ]);
    expect(effectiveLines(store.metrics.lines(["c"]), "forecasts").map((l) => [l.data.scope, l.data.finish])).toEqual([["P1", "2026-11-21"]]);

    const many = Array.from({ length: 25_000 }, (_, i) => ({ project: "b", seq: i + 1, data: { at, scope: `S${i}`, type: "plan", finish: "2026-12-01" } as Record<string, unknown> }));
    const fixes = Array.from({ length: 25_000 }, (_, i) => ({ project: "b", seq: 25_001 + i, data: { at: "2026-11-02T00:00:00Z", corrects: at, scope: `S${i}`, type: "plan", finish: "2026-12-02" } as Record<string, unknown> }));
    const t0 = Date.now();
    const out = effectiveLines([...many, ...fixes], "forecasts");
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(out).toHaveLength(25_000);
    expect(out.every((l) => l.data.finish === "2026-12-02" && l.data.at === at)).toBe(true);
  });

  it("AC-34: the whole table without a size", () => {
    store.metrics.push("l", "a", "tasks", [t("a", "M", "feature", 60), t("a", "S", "bug", 30), t("a", "s", "BUG", 20)]);
    expect(store.metrics.calibrationTable()).toEqual([
      { size: "M", kind: "feature", median_h: 1, p90_h: 1, n: 1, bias: 1, projects: 1 },
      { size: "S", kind: "bug", median_h: 0.42, p90_h: 0.48, n: 2, bias: 0.42, projects: 1 },
    ]);
  });

  it("AC-34: a size or kind with free text is refused", () => {
    expect(() => store.metrics.calibration({ size: "" })).toThrow(/size/);
    expect(() => store.metrics.calibration({ size: "M", kind: "big feature" })).toThrow(/kind/);
  });
});

describe("AC-35 and AC-36: REST calibration and the sync command", () => {
  let server: Server;
  let base: string;
  let token: string;
  let shared: Store;
  let up = true;

  beforeAll(async () => {
    shared = new Store(openDb(":memory:"));
    token = shared.addToken("laptop");
    server = startServer(shared, { host: "127.0.0.1", port: 0, dataDir: "", leaseHours: 4, maxBodyBytes: 1_000_000 }) as Server;
    await new Promise<void>((r) => server.once("listening", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const conn = () => ({ url: up ? base : "http://127.0.0.1:1", token, timeoutMs: 2000 });

  function repo(name: string): { root: string; dir: string } {
    const root = join(mkdtempSync(join(tmpdir(), "ats-sync-")), name);
    const dir = join(root, "docs", "metrics");
    mkdirSync(dir, { recursive: true });
    return { root, dir };
  }
  const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

  it("AC-35: GET /v1/metrics/calibration", async () => {
    shared.metrics.push("l", "cal-a", "tasks", [{ seq: 1, id: "T1", size: "S", kind: "bug", eta_h: 0.5, active_min: 30, outcome: "done" }]);
    const auth = { authorization: `Bearer ${token}` };
    const one = await (await fetch(`${base}/v1/metrics/calibration?size=S&kind=bug`, { headers: auth })).json();
    expect(one).toMatchObject({ n: 1, median_h: 0.5 });
    const table = await (await fetch(`${base}/v1/metrics/calibration`, { headers: auth })).json();
    expect(table.table.length).toBeGreaterThan(0);
    expect((await fetch(`${base}/v1/metrics/calibration?size=S&kind=a%20b`, { headers: auth })).status).toBe(400);
    expect((await fetch(`${base}/v1/metrics/calibration?size=S`)).status).toBe(401);
  });

  it("AC-36: the project id comes from docs/conventions.md, else the folder name", () => {
    const { root } = repo("My Project");
    expect(metricsProject(root)).toBe("my-project");
    writeFileSync(join(root, "docs", "conventions.md"), "# Conventions\n- metrics_project: `shop-api`\n");
    expect(metricsProject(root)).toBe("shop-api");
  });

  it("AC-36: seq is the line number; bad lines are skipped and counted", () => {
    const { dir } = repo("p");
    writeFileSync(join(dir, "tasks.jsonl"), '{"id":"T1"}\n\nnot json\n[1]\n{"id":"T5"}\n');
    expect(readMetricsFile(join(dir, "tasks.jsonl"))).toEqual({ lines: [{ seq: 1, value: { id: "T1" } }, { seq: 5, value: { id: "T5" } }], bad: [3, 4], total: 5 });
  });

  it("AC-36: chunks respect the line and byte limits", () => {
    expect(chunks(Array.from({ length: 1200 }, (_, i) => i), () => 10).map((c) => c.length)).toEqual([500, 500, 200]);
    expect(chunks([1, 2, 3], () => 200 * 1024).map((c) => c.length)).toEqual([1, 1, 1]);
  });

  it("AC-36: sync pushes new lines once, records sync.json, and strips content before sending", async () => {
    const { root, dir } = repo("sync-one");
    writeFileSync(
      join(dir, "tasks.jsonl"),
      jsonl([
        { id: "T1", size: "M", kind: "feature", eta_h: 2, active_min: 100, outcome: "done", title: "Private title", note: "private note", tests: "pass 3/3" },
        { id: "T2", size: "S", kind: "bug", eta_h: 0.5, active_min: 20, outcome: "done" },
      ]),
    );
    writeFileSync(join(dir, "forecasts.jsonl"), jsonl([{ at: "2026-11-01T10:00:00Z", scope: "P1", type: "plan", eta_h: 3, p90_h: 6, reason: "first plan" }]));
    const bodies: string[] = [];
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (init?.body) bodies.push(String(init.body));
      return real(input, init);
    });
    const out: string[] = [];
    try {
      expect(await syncMetrics({ cwd: root, conn: conn() }, (s) => out.push(s))).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(bodies.join("")).not.toMatch(/Private title|private note|pass 3\/3|first plan/);
    expect(out.at(-1)).toMatch(/sync-one synced, 3 new line\(s\) \(tasks 2, forecasts 1, phases 0\); commit docs\/metrics\/sync.json/);
    expect(JSON.parse(readFileSync(join(dir, "sync.json"), "utf8"))).toEqual({ project: "sync-one", acknowledged: { tasks: 2, forecasts: 1, phases: 0 } });
    expect(shared.metrics.lines(["sync-one"]).some((l) => "title" in l.data)).toBe(false);

    // Nothing new: nothing sent, sync.json untouched.
    out.length = 0;
    expect(await syncMetrics({ cwd: root, conn: conn() }, (s) => out.push(s))).toBe(0);
    expect(out.at(-1)).toMatch(/0 new line\(s\)/);
    expect(out.at(-1)).not.toMatch(/commit/);

    // One more line: only it is sent.
    appendFileSync(join(dir, "tasks.jsonl"), jsonl([{ id: "T3", size: "M", kind: "feature", eta_h: 2, active_min: 130, outcome: "done" }]));
    out.length = 0;
    expect(await syncMetrics({ cwd: root, conn: conn() }, (s) => out.push(s))).toBe(0);
    expect(out.at(-1)).toMatch(/1 new line\(s\) \(tasks 3/);
  });

  it("AC-36 (AC2 of the contract): with the store down nothing is lost; the next sync sends the missed lines", async () => {
    const { root, dir } = repo("sync-down");
    writeFileSync(join(dir, "tasks.jsonl"), jsonl([{ id: "T1", size: "M", eta_h: 1, active_min: 50, outcome: "done" }]));
    const out: string[] = [];
    up = false;
    try {
      expect(await syncMetrics({ cwd: root, conn: conn() }, (s) => out.push(s))).toBe(2);
    } finally {
      up = true;
    }
    expect(out.at(-1)).toMatch(/store unreachable.*next sync sends it/);
    expect(() => readFileSync(join(dir, "sync.json"))).toThrow();
    appendFileSync(join(dir, "tasks.jsonl"), jsonl([{ id: "T2", size: "M", eta_h: 1, active_min: 70, outcome: "done" }]));
    expect(await syncMetrics({ cwd: root, conn: conn() }, (s) => out.push(s))).toBe(0);
    expect(shared.metrics.status("sync-down").max_seq.tasks).toBe(2);
  });

  it("AC-36: after a server reset the next sync sends the whole history; dry run sends nothing", async () => {
    const { root, dir } = repo("sync-reset");
    writeFileSync(join(dir, "phases.jsonl"), jsonl([{ id: "P1", planned_h: 8, actual_h: 10 }, { id: "P2", planned_h: 4, actual_h: 3 }]));
    await syncMetrics({ cwd: root, conn: conn() }, () => {});
    shared.metrics.reset("sync-reset");
    const out: string[] = [];
    expect(await syncMetrics({ cwd: root, conn: conn(), dryRun: true }, (s) => out.push(s))).toBe(0);
    expect(out).toContain("would push 2 phases line(s): seq 1 to 2");
    expect(shared.metrics.status("sync-reset").max_seq.phases).toBe(0);
    await syncMetrics({ cwd: root, conn: conn() }, () => {});
    expect(shared.metrics.status("sync-reset").max_seq.phases).toBe(2);
    // The store has more lines than the file: sync.json records only what the file holds.
    shared.metrics.push("l", "sync-reset", "phases", [{ seq: 3, id: "P3" }]);
    out.length = 0;
    expect(await syncMetrics({ cwd: root, conn: conn() }, (s) => out.push(s))).toBe(0);
    expect(out.join("\n")).toMatch(/append-only/);
    expect(JSON.parse(readFileSync(join(dir, "sync.json"), "utf8")).acknowledged.phases).toBe(2);
  });

  it("AC-36: a wrong token is a refusal (exit 1), and no metrics files is not an error", async () => {
    const { root, dir } = repo("sync-auth");
    const out: string[] = [];
    expect(await syncMetrics({ cwd: root, conn: conn() }, (s) => out.push(s))).toBe(0);
    expect(out.at(-1)).toMatch(/nothing to push/);
    writeFileSync(join(dir, "tasks.jsonl"), jsonl([{ id: "T1" }]));
    expect(await syncMetrics({ cwd: root, conn: { ...conn(), token: "ats_wrong" } }, (s) => out.push(s))).toBe(1);
    expect(out.at(-1)).toMatch(/refused/);
  });
});
