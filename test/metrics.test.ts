// Copyright (c) 2026 OneVector LLC
// SPDX-License-Identifier: MIT
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { openDb } from "../src/db.js";
import { MAX_LINES_PER_PUSH } from "../src/metrics.js";
import { startServer } from "../src/server.js";
import { Store, TaskError } from "../src/store.js";

const task = (seq: number, extra: Record<string, unknown> = {}) => ({
  seq,
  id: `T1.${seq}`,
  phase: "P1",
  size: "M",
  kind: "feature",
  eta_h: 2,
  p90_h: 4,
  started: "2026-11-01T10:00:00Z",
  ended: "2026-11-01T12:30:00Z",
  blocked_min: 0,
  active_min: 150,
  rework: 0,
  outcome: "done",
  bias: 1,
  confidence: "low",
  tokens: null,
  ...extra,
});

let store: Store;
beforeEach(() => {
  store = new Store(openDb(":memory:"), { now: () => new Date("2026-11-30T00:00:00Z") });
});

describe("AC-30: idempotent push", () => {
  it("AC-30: pushing the same lines twice stores them once", () => {
    const lines = [task(1), task(2), task(3)];
    const a = store.metrics.push("laptop", "proj-a", "tasks", lines);
    expect(a).toMatchObject({ stored: 3, duplicates: 0, conflicts: [], rejected: [] });
    expect(a.max_seq).toEqual({ tasks: 3, forecasts: 0, phases: 0 });
    const b = store.metrics.push("laptop", "proj-a", "tasks", lines);
    expect(b).toMatchObject({ stored: 0, duplicates: 3, conflicts: [] });
    expect(store.metrics.status("proj-a").lines.tasks).toBe(3);
  });

  it("AC-30: field order does not matter for a duplicate", () => {
    store.metrics.push("laptop", "proj-a", "tasks", [{ seq: 1, id: "T1", size: "S" }]);
    expect(store.metrics.push("laptop", "proj-a", "tasks", [{ size: "S", id: "T1", seq: 1 }]).duplicates).toBe(1);
  });

  it("AC-30: a resend with different content keeps the stored copy and reports the conflict", () => {
    store.metrics.push("laptop", "proj-a", "tasks", [task(1)]);
    const r = store.metrics.push("laptop", "proj-a", "tasks", [task(1, { active_min: 999 }), task(2)]);
    expect(r).toMatchObject({ stored: 1, conflicts: [1] });
    expect(store.metrics.lines(["proj-a"])[0].data.active_min).toBe(150);
  });

  it("AC-30: seqs are per project and per file", () => {
    store.metrics.push("laptop", "proj-a", "tasks", [task(1)]);
    store.metrics.push("laptop", "proj-b", "tasks", [task(1)]);
    store.metrics.push("laptop", "proj-a", "forecasts", [{ seq: 1, at: "2026-11-01T10:00:00Z", scope: "P1", type: "plan", eta_h: 8 }]);
    expect(store.metrics.status("proj-a").max_seq).toEqual({ tasks: 1, forecasts: 1, phases: 0 });
    expect(store.metrics.status("proj-b").max_seq).toEqual({ tasks: 1, forecasts: 0, phases: 0 });
  });

  it("AC-30: lines without a valid seq are rejected; the rest are stored", () => {
    const r = store.metrics.push("laptop", "proj-a", "tasks", [task(1), { id: "x" }, { seq: 0 }, { seq: 2.5 }, "text", null, task(2)]);
    expect(r.stored).toBe(2);
    expect(r.rejected.map((x) => x.index)).toEqual([1, 2, 3, 4, 5]);
  });

  it("AC-30: bad project, file or batch size is refused", () => {
    const err = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        expect(e).toBeInstanceOf(TaskError);
        return (e as TaskError).code;
      }
      return "none";
    };
    expect(err(() => store.metrics.push("l", "Bad Name", "tasks", []))).toBe("invalid");
    expect(err(() => store.metrics.push("l", "proj-a", "notes", []))).toBe("invalid");
    expect(err(() => store.metrics.push("l", "proj-a", "tasks", "nope"))).toBe("invalid");
    expect(err(() => store.metrics.push("l", "proj-a", "tasks", Array.from({ length: MAX_LINES_PER_PUSH + 1 }, (_, i) => task(i + 1))))).toBe("invalid");
  });
});

describe("AC-31: numbers, not content", () => {
  it("AC-31: fields outside the allowed list are dropped and named", () => {
    const r = store.metrics.push("laptop", "proj-a", "tasks", [
      task(1, { title: "Secret feature", note: "customer X", tests: "pass 6/6", eta_basis: "median of 4", path: "/src/a.ts", discoveries: 2 }),
    ]);
    expect(r.dropped_fields).toEqual(["discoveries", "eta_basis", "note", "path", "tests", "title"]);
    const data = store.metrics.lines(["proj-a"])[0].data;
    expect(Object.keys(data).sort()).toEqual(
      ["active_min", "bias", "blocked_min", "confidence", "ended", "eta_h", "id", "kind", "outcome", "p90_h", "phase", "rework", "size", "started", "tokens"].sort(),
    );
  });

  it("AC-31: free text in an allowed field is dropped (ids, sizes and kinds are short tokens)", () => {
    const r = store.metrics.push("laptop", "proj-a", "tasks", [
      task(1, { id: "Fix the login for ACME", kind: "a".repeat(80), started: "yesterday", eta_h: "2", rework: -1, active_min: Infinity }),
    ]);
    expect(r.dropped_fields).toEqual(["active_min", "eta_h", "id", "kind", "rework", "started"]);
  });

  it("AC-31 (review B4): paths, spaced sentences and words outside the vocabularies don't fit in id, kind, outcome or other short fields (a short id like a.b still can)", () => {
    const r = store.metrics.push("laptop", "proj-a", "tasks", [
      task(1, { id: "src/auth/login.ts", phase: "P1+bob", kind: "fix-acme-corp-payroll-leak", outcome: "called+bob.smith", confidence: "sure", size: "huge" }),
    ]);
    expect(r.dropped_fields).toEqual(["confidence", "id", "kind", "outcome", "phase", "size"]);
    const p = store.metrics.push("laptop", "proj-a", "phases", [{ seq: 1, id: "P1", tasks: ["T1", "docs/secret-plan.md"] }]);
    expect(p.dropped_fields).toEqual(["tasks"]);
    const f = store.metrics.push("laptop", "proj-a", "forecasts", [{ seq: 1, at: "2026-11-01T10:00:00Z", scope: "a/b", type: "guess" }]);
    expect(f.dropped_fields).toEqual(["scope", "type"]);
  });

  it("AC-31: fixed vocabularies are matched without case and stored in one spelling", () => {
    store.metrics.push("laptop", "proj-a", "tasks", [task(1, { size: "m", kind: "cr", outcome: "Done", confidence: "HIGH" })]);
    expect(store.metrics.lines(["proj-a"])[0].data).toMatchObject({ size: "M", kind: "CR", outcome: "done", confidence: "high" });
  });

  it("AC-31 (review B2): times must be real dates, with a zone when they have a time of day; numbers can't be negative", () => {
    const r = store.metrics.push("laptop", "proj-a", "tasks", [
      task(1, { started: "2026-13-45T10:00Z", ended: "2026-02-30", eta_h: -1, blocked_min: -5, tokens: -1 }),
      task(2, { started: "2026-11-01T10:00", ended: "2026-11-01T25:00:00Z" }),
      task(3, { started: "2026-11-01", ended: "2026-11-01T10:00:00+02:00" }),
    ]);
    expect(r.dropped_fields).toEqual(["blocked_min", "ended", "eta_h", "started", "tokens"]);
    const lines = store.metrics.lines(["proj-a"]);
    expect(lines[0].data.started).toBeUndefined();
    expect(lines[1].data.started).toBeUndefined();
    expect(lines[2].data).toMatchObject({ started: "2026-11-01", ended: "2026-11-01T10:00:00+02:00" });
  });

  it("AC-31 (review B3): a project's file holds a bounded number of lines", async () => {
    const { MAX_LINES_PER_FILE } = await import("../src/metrics.js");
    const db = (store as unknown as { metrics: { db: import("better-sqlite3").Database } }).metrics.db;
    const ins = db.prepare("INSERT INTO metrics_lines (project, file, seq, data, received_at, pushed_by) VALUES ('proj-a', 'tasks', ?, '{}', 'x', 'x')");
    db.transaction(() => {
      for (let i = 1; i < MAX_LINES_PER_FILE; i++) ins.run(i);
    })();
    const r = store.metrics.push("laptop", "proj-a", "tasks", [task(MAX_LINES_PER_FILE), task(MAX_LINES_PER_FILE + 1)]);
    expect(r.stored).toBe(1);
    expect(r.rejected[0].reason).toMatch(/at most/);
  });

  it("AC-31: forecasts keep reason, and phases keep text, only for an opted-in project", () => {
    const fc = { seq: 1, at: "2026-11-01T10:00:00Z", scope: "P1", type: "warning", eta_h: 3, p90_h: 6, finish: "2026-11-02", finish_p90: "2026-11-03", reason: "vendor late" };
    expect(store.metrics.push("l", "proj-a", "forecasts", [fc]).dropped_fields).toEqual(["reason"]);
    store.metrics.setSendTitles("proj-b", true);
    expect(store.metrics.push("l", "proj-b", "forecasts", [fc]).dropped_fields).toEqual([]);
    expect(store.metrics.push("l", "proj-b", "tasks", [task(1, { title: "Login page" })]).dropped_fields).toEqual([]);
    expect(store.metrics.lines(["proj-b"]).find((l) => l.file === "tasks")!.data.title).toBe("Login page");
  });

  it("AC-31: opting out removes the text already stored", () => {
    store.metrics.setSendTitles("proj-b", true);
    store.metrics.push("l", "proj-b", "tasks", [task(1, { title: "Login page" }), task(2)]);
    expect(store.metrics.setSendTitles("proj-b", false)).toEqual({ stripped: 1 });
    expect(store.metrics.lines(["proj-b"]).some((l) => "title" in l.data)).toBe(false);
  });

  it("AC-31: phase lines take counts or id lists", () => {
    const r = store.metrics.push("l", "proj-a", "phases", [
      { seq: 1, id: "P1", planned_h: 8, actual_h: 9.5, tasks: ["T1.1", "T1.2"], over_p90: 0, blocked_min: 30, rework: 1, tokens: null, bias_after: 1.2, planned_finish: "2026-11-02", actual_finish: "2026-11-02T18:00:00Z" },
      { seq: 2, id: "P2", tasks: ["a task with spaces"] },
    ]);
    expect(r.stored).toBe(2);
    expect(r.dropped_fields).toEqual(["tasks"]);
  });

  it("AC-31: an oversized line is rejected", () => {
    store.metrics.setSendTitles("proj-a", true);
    const huge = { seq: 1, id: "P1", tasks: Array.from({ length: 400 }, (_, i) => `TASK-ID-${i}`) };
    expect(store.metrics.push("l", "proj-a", "phases", [huge]).rejected[0].reason).toMatch(/bytes/);
  });
});

describe("AC-33: server CLI", () => {
  it("AC-33: metrics list, opt-in and reset", () => {
    const dir = mkdtempSync(join(tmpdir(), "ats-metrics-"));
    const env = { ...process.env };
    process.env.AGENTTASK_DATA_DIR = dir;
    try {
      const out: string[] = [];
      const say = (s: string) => out.push(s);
      expect(run(["metrics", "opt-in", "proj-a", "--titles", "on"], say)).toBe(0);
      expect(run(["metrics", "opt-in", "proj-a", "--titles", "maybe"], say)).toBe(1);
      const s = new Store(openDb(`${dir}/agenttaskservice.db`));
      s.metrics.push("l", "proj-a", "tasks", [task(1, { title: "x" })]);
      expect(run(["metrics", "list"], say)).toBe(0);
      expect(out.join("\n")).toMatch(/proj-a\t1 lines\tlast push .*\ttitles on/);
      expect(run(["metrics", "reset", "proj-a"], say)).toBe(0);
      expect(out.at(-1)).toMatch(/removed 1 metrics lines/);
      expect(s.metrics.status("proj-a").max_seq.tasks).toBe(0);
    } finally {
      process.env.AGENTTASK_DATA_DIR = env.AGENTTASK_DATA_DIR;
      if (env.AGENTTASK_DATA_DIR === undefined) delete process.env.AGENTTASK_DATA_DIR;
    }
  });
});

describe("AC-32: MCP tools and REST", () => {
  let server: Server;
  let base: string;
  let token: string;
  let shared: Store;

  beforeAll(async () => {
    shared = new Store(openDb(":memory:"));
    token = shared.addToken("laptop");
    server = startServer(shared, { host: "127.0.0.1", port: 0, dataDir: "", leaseHours: 4, maxBodyBytes: 20_000 }) as Server;
    await new Promise<void>((r) => server.once("listening", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("AC-32: record_metrics and metrics_status over MCP", async () => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      return { error: r.isError === true, value: JSON.parse(r.content[0].text) };
    };
    const a = await call("record_metrics", { project: "mcp-proj", file: "tasks", lines: [task(1), task(2)] });
    expect(a.error).toBe(false);
    expect(a.value).toMatchObject({ stored: 2, max_seq: { tasks: 2 } });
    const again = await call("record_metrics", { project: "mcp-proj", file: "tasks", lines: [task(1), task(2)] });
    expect(again.value).toMatchObject({ stored: 0, duplicates: 2 });
    const st = await call("metrics_status", { project: "mcp-proj" });
    expect(st.value).toEqual({ project: "mcp-proj", max_seq: { tasks: 2, forecasts: 0, phases: 0 }, lines: { tasks: 2, forecasts: 0, phases: 0 }, send_titles: false });
    const bad = await call("record_metrics", { project: "BAD", file: "tasks", lines: [] });
    expect(bad.error).toBe(true);
    expect(bad.value.error).toBe("invalid");
    expect(shared.metrics.lines(["mcp-proj"])[0]).toMatchObject({ seq: 1 });
    await client.close();
  });

  it("AC-32: REST push and status need a token", async () => {
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    expect((await fetch(`${base}/v1/metrics/status?project=rest-proj`)).status).toBe(401);
    expect((await fetch(`${base}/v1/metrics/push`, { method: "POST", body: "{}" })).status).toBe(401);
    const push = await fetch(`${base}/v1/metrics/push`, { method: "POST", headers: auth, body: JSON.stringify({ project: "rest-proj", file: "tasks", lines: [task(1)] }) });
    expect(push.status).toBe(200);
    expect(await push.json()).toMatchObject({ stored: 1, max_seq: { tasks: 1 } });
    const st = await fetch(`${base}/v1/metrics/status?project=rest-proj`, { headers: auth });
    expect((await st.json()).max_seq.tasks).toBe(1);
    expect((await fetch(`${base}/v1/metrics/status?project=Bad`, { headers: auth })).status).toBe(400);
    expect((await fetch(`${base}/v1/metrics/push`, { method: "POST", headers: auth, body: "not json" })).status).toBe(400);
    expect((await fetch(`${base}/v1/metrics/push`, { method: "POST", headers: auth, body: "null" })).status).toBe(400);
    expect((await fetch(`${base}/v1/metrics/push`, { headers: auth })).status).toBe(405);
    const big = await fetch(`${base}/v1/metrics/push`, { method: "POST", headers: auth, body: JSON.stringify({ project: "rest-proj", file: "tasks", lines: Array.from({ length: 200 }, (_, i) => task(i + 1)) }) });
    expect(big.status).toBe(413);
  });
});
