// Copyright (c) 2026 OneVector LLC
// SPDX-License-Identifier: MIT
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { buildReport, reportMarkdown } from "../src/report.js";
import { reportHtml } from "../src/report-html.js";
import { startServer, startUi } from "../src/server.js";
import { Store } from "../src/store.js";

/** 12 tasks for project "alpha": ETA 1 h each, actuals chosen so tasks 4 and 9 run past their P90 of 2 h. */
const ACTUALS = [60, 30, 90, 150, 45, 60, 75, 120, 200, 50, 66, 54];
const alpha = ACTUALS.map((active_min, i) => ({
  seq: i + 1,
  id: `T${i + 1}`,
  phase: i < 6 ? "P1" : "P2",
  size: i % 3 === 0 ? "L" : "M",
  kind: "feature",
  eta_h: 1,
  p90_h: 2,
  ended: `2026-11-${String(i + 1).padStart(2, "0")}T12:00:00Z`,
  blocked_min: 10,
  active_min,
  rework: i === 3 ? 1 : 0,
  outcome: "done",
  tokens: null,
}));

function fixture(): Store {
  const s = new Store(openDb(":memory:"));
  s.metrics.push("t", "alpha", "tasks", alpha);
  s.metrics.push("t", "alpha", "phases", [{ seq: 1, id: "P1", planned_h: 6, actual_h: 7.5 }]);
  s.metrics.push("t", "alpha", "forecasts", [
    { seq: 1, at: "2026-11-01T00:00:00Z", scope: "alpha", type: "plan", eta_h: 12, finish: "2026-11-20", finish_p90: "2026-11-25" },
    { seq: 2, at: "2026-11-05T00:00:00Z", scope: "P1", type: "warning", eta_h: 3, finish: "2026-11-30" },
    { seq: 3, at: "2026-11-08T00:00:00Z", scope: "alpha", type: "reforecast", eta_h: 14, finish: "2026-11-22", finish_p90: "2026-11-27" },
  ]);
  s.metrics.push("t", "beta", "tasks", [
    { seq: 1, id: "B1", phase: "P1", size: "S", kind: "bug", eta_h: 0.5, p90_h: 1, ended: "2026-11-03T10:00:00Z", active_min: 30, outcome: "done", tokens: 120000 },
    { seq: 2, id: "B2", phase: "P1", size: "S", kind: "bug", eta_h: 0.5, p90_h: 1, ended: "2026-11-04T10:00:00Z", active_min: null, outcome: "done" },
  ]);
  return s;
}

describe("AC-37/38: the cross-project report", () => {
  it("M1: 12 tasks give 12 pairs with the 2 over-P90 tasks flagged", () => {
    const r = buildReport(fixture().metrics.lines(["alpha"]), { projects: ["alpha"] });
    expect(r.tasks).toHaveLength(12);
    expect(r.tasks.filter((t) => t.over_p90).map((t) => t.id)).toEqual(["T4", "T9"]);
    expect(r.tiles).toMatchObject({ tasks_done: 12, planned_h: 12, within_p90: 0.833 });
  });

  it("M2: the rolling median of the last 10 matches a hand computation", () => {
    const r = buildReport(fixture().metrics.lines(["alpha"]), { projects: ["alpha"] });
    // last 10 ratios (tasks 3..12): 1.5 2.5 .75 1 1.25 2 3.33 .83 1.1 .9 -> sorted middle pair 1.1 and 1.25
    expect(r.accuracy.at(-1)!.rolling_median).toBeCloseTo(1.175, 3);
    expect(r.accuracy[0].rolling_median).toBe(1);
    expect(r.tiles.bias).toBe(1.18);
  });

  it("M3: filters apply to every chart and table", () => {
    const s = fixture();
    const r = buildReport(s.metrics.lines(["alpha"]), { projects: ["alpha"], since: "2026-11-07", until: "2026-11-09" });
    expect(r.tasks.map((t) => t.id)).toEqual(["T7", "T8", "T9"]);
    expect(r.accuracy).toHaveLength(3);
    expect(r.phases.map((p) => p.id)).toEqual(["P2"]);
    expect(r.warnings).toHaveLength(0);
    expect(r.comparison).toEqual([expect.objectContaining({ project: "alpha", tasks: 3 })]);
  });

  it("phases come from phase lines where logged, else from tasks; time and rework add up", () => {
    const r = buildReport(fixture().metrics.lines(["alpha"]), { projects: ["alpha"] });
    expect(r.phases).toEqual([
      expect.objectContaining({ id: "P1", planned_h: 6, actual_h: 7.5, source: "phase line", active_min: 435, blocked_min: 60, rework: 1, tasks: 6 }),
      expect.objectContaining({ id: "P2", planned_h: 6, actual_h: 9.42, source: "tasks", active_min: 565, blocked_min: 60, rework: 0, tasks: 6 }),
    ]);
  });

  it("M5: tokens show as not measured; the tokens chart only appears when measured", () => {
    const s = fixture();
    const a = buildReport(s.metrics.lines(["alpha"]), { projects: ["alpha"] });
    expect(a.tokens_measured).toBe(false);
    expect(reportMarkdown(a)).toContain("_Tokens not measured._");
    expect(reportHtml(a, { all: ["alpha"], chosen: ["alpha"] })).not.toContain("6. Tokens</h2>");
    const both = buildReport(s.metrics.lines(), {});
    expect(both.tokens_measured).toBe(true);
    expect(reportHtml(both, { all: ["alpha", "beta"], chosen: [] })).toContain("6. Tokens</h2>");
  });

  it("M6: the same input gives byte-identical output", () => {
    const s = fixture();
    const a = buildReport(s.metrics.lines(), {});
    const b = buildReport(s.metrics.lines(), {});
    expect(reportMarkdown(a)).toBe(reportMarkdown(b));
    expect(reportHtml(a, { all: ["alpha", "beta"], chosen: [] })).toBe(reportHtml(b, { all: ["alpha", "beta"], chosen: [] }));
  });

  it("M7: the burn-up marks the finish from the latest plan or re-forecast, not a warning", () => {
    const r = buildReport(fixture().metrics.lines(["alpha"]), { projects: ["alpha"] });
    expect(r.burnup).toMatchObject({ finish: "2026-11-22", finish_p90: "2026-11-27" });
    expect(r.burnup!.points.at(-1)).toEqual({ date: "2026-11-12", planned_h: 12, actual_h: 16.67 });
    expect(buildReport(fixture().metrics.lines(), {}).burnup).toBeNull();
  });

  it("review B1: plan lines sharing an at all count; the finish comes from the latest plan, not a warning", () => {
    const s = new Store(openDb(":memory:"));
    const at = "2026-12-01T09:00:00Z";
    s.metrics.push("t", "p", "tasks", [{ seq: 1, id: "T1", eta_h: 1, active_min: 60, ended: "2026-12-01T12:00:00Z", outcome: "done" }]);
    s.metrics.push("t", "p", "forecasts", [
      { seq: 1, at, scope: "P1", type: "plan", finish: "2026-12-02", finish_p90: "2026-12-03" },
      { seq: 2, at, scope: "P2", type: "plan", finish: "2026-12-05", finish_p90: "2026-12-07" },
      { seq: 3, at, scope: "P2", type: "warning", finish: "2026-12-09" },
    ]);
    const r = buildReport(s.metrics.lines(), { projects: ["p"] });
    expect(r.tiles).toMatchObject({ forecast_finish: "2026-12-05", forecast_finish_p90: "2026-12-07", expected_finish: "2026-12-02", warnings: 1 });
  });

  it("review round 2 note 3: project-wide forecast lines win over phase lines", () => {
    const s = new Store(openDb(":memory:"));
    s.metrics.push("t", "p", "tasks", [{ seq: 1, id: "T1", eta_h: 1, active_min: 60, ended: "2026-12-01T12:00:00Z", outcome: "done" }]);
    s.metrics.push("t", "p", "forecasts", [
      { seq: 1, at: "2026-12-01T09:00:00Z", scope: "P1", type: "plan", finish: "2026-12-02" },
      { seq: 2, at: "2026-12-01T09:00:00Z", scope: "p", type: "plan", finish: "2026-12-20" },
      { seq: 3, at: "2026-12-05T09:00:00Z", scope: "P2", type: "reforecast", finish: "2026-12-08" },
    ]);
    expect(buildReport(s.metrics.lines(), { projects: ["p"] }).tiles).toMatchObject({ forecast_finish: "2026-12-20", expected_finish: "2026-12-20" });
  });

  it("review minor 2: a task is never both within ETA and over P90", () => {
    const s = new Store(openDb(":memory:"));
    s.metrics.push("t", "p", "tasks", [{ seq: 1, id: "T1", eta_h: 2, p90_h: 2, active_min: 120.2, ended: "2026-12-01T12:00:00Z", outcome: "done" }]);
    const r = buildReport(s.metrics.lines(), {});
    expect(r.tasks[0].over_p90).toBe(true);
    expect(r.tiles.within_eta).toBe(0);
  });

  it("review B2: a bad date already in the store never breaks the page", () => {
    const s = new Store(openDb(":memory:"));
    s.metrics.push("t", "p", "tasks", [{ seq: 1, id: "T1", eta_h: 1, active_min: 60, ended: "2026-12-01T12:00:00Z", outcome: "done" }]);
    const db = (s.metrics as unknown as { db: import("better-sqlite3").Database }).db;
    db.prepare("INSERT INTO metrics_lines (project, file, seq, data, received_at, pushed_by) VALUES ('p', 'tasks', 2, ?, 'x', 'x')").run(JSON.stringify({ id: "T2", eta_h: 1, active_min: 30, ended: "2026-13-45T10:00Z", outcome: "done" }));
    db.prepare("INSERT INTO metrics_lines (project, file, seq, data, received_at, pushed_by) VALUES ('p', 'forecasts', 1, ?, 'x', 'x')").run(JSON.stringify({ at: "2026-12-01T00:00:00Z", type: "plan", finish: "2026-99-99" }));
    const r = buildReport(s.metrics.lines(), { projects: ["p"] });
    expect(() => reportHtml(r, { all: ["p"], chosen: ["p"] })).not.toThrow();
  });

  it("review B3: a large history builds in linear time", () => {
    const s = new Store(openDb(":memory:"));
    for (let b = 0; b < 30; b++) {
      s.metrics.push("t", "big", "tasks", Array.from({ length: 1000 }, (_, i) => ({ seq: b * 1000 + i + 1, id: `T${b * 1000 + i + 1}`, phase: "P1", size: "M", kind: "feature", eta_h: 1, p90_h: 2, active_min: 50 + (i % 30), ended: "2026-11-01T12:00:00Z", outcome: "done" })));
    }
    const t0 = Date.now();
    const r = buildReport(s.metrics.lines(), {});
    reportHtml(r, { all: ["big"], chosen: [] });
    expect(r.tasks).toHaveLength(30_000);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("per-project comparison and data notes", () => {
    const r = buildReport(fixture().metrics.lines(), {});
    expect(r.comparison.map((p) => [p.project, p.tasks, p.bias])).toEqual([
      ["alpha", 12, 1.18],
      ["beta", 1, 1],
    ]);
    expect(r.notes[0]).toMatch(/1 task line\(s\) have no measured active time/);
  });

  it("charts without data say so instead of drawing empty axes", () => {
    const html = reportHtml(buildReport([], {}), { all: [], chosen: [] });
    expect(html).toContain("No tasks with an ETA in this selection.");
    expect(html).not.toContain("<svg");
  });
});

describe("AC-37: /ui/metrics and AC-38: metrics_report", () => {
  let store: Store;
  let api: Server;
  let ui: Server;
  let apiBase: string;
  let uiBase: string;
  let token: string;
  const cfg = { host: "127.0.0.1", port: 0, dataDir: "", leaseHours: 4, maxBodyBytes: 100_000, ui: { host: "127.0.0.1", port: 0 } };
  const up = async (s: Server) => {
    if (!s.listening) await new Promise<void>((r) => s.once("listening", () => r()));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  };

  beforeAll(async () => {
    store = fixture();
    token = store.addToken("admin");
    // An opted-in project's title must be escaped wherever it shows.
    store.metrics.setSendTitles("gamma", true);
    store.metrics.push("t", "gamma", "forecasts", [{ seq: 1, at: "2026-11-02T00:00:00Z", scope: "P1", type: "warning", reason: '<script>alert("x")</script>' }]);
    api = startServer(store, cfg) as Server;
    ui = startUi(store, cfg) as Server;
    apiBase = await up(api);
    uiBase = await up(ui);
  });
  afterAll(async () => {
    await new Promise<void>((r) => api.close(() => r()));
    await new Promise<void>((r) => ui.close(() => r()));
  });

  it("AC-37: needs sign-in, keeps the strict CSP, has no script, escapes text, and filters", async () => {
    const anon = await fetch(`${uiBase}/ui/metrics`, { redirect: "manual" });
    expect(anon.status).toBe(303);
    const { sid } = store.createSession("admin");
    const get = (q = "") => fetch(`${uiBase}/ui/metrics${q}`, { headers: { cookie: `ats_ui=${sid}` } });
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await r.text();
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    for (const t of ["Per-project comparison", "1. ETA vs actual per task", "2. Estimate accuracy over time", "3. Planned vs actual by phase", "4. Burn-up", "5. Where time went", "6. Tokens"]) expect(html).toContain(t);
    expect(html).toContain("Choose one project in the filter");
    const one = await (await get("?project=alpha&since=2026-11-07&until=bad")).text();
    expect(one).toContain('value="alpha" checked');
    expect(one).toContain("forecast 2026-11-22");
    // A project that never pushed is ignored, not reported as empty.
    const unknown = await (await get("?project=nope")).text();
    expect(unknown).toContain("<td>alpha</td>");
    const css = await (await fetch(`${uiBase}/ui/style.css`)).text();
    expect(css).toContain(".viz");
  });

  it("AC-37: the API port does not serve the report", async () => {
    expect((await fetch(`${apiBase}/ui/metrics`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
  });

  it("AC-38: metrics_report returns the markdown tables", async () => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${apiBase}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const r = (await client.callTool({ name: "metrics_report", arguments: { projects: ["alpha"], since: "2026-11-01" } })) as { content: { text: string }[]; isError?: boolean };
    expect(r.isError).toBeFalsy();
    const md = r.content[0].text;
    expect(md).toContain("# Cross-project metrics report");
    expect(md).toContain("| alpha | T4 | L | feature | 1 | 2 | 2.5 | +150% (over P90) |");
    expect(md).toContain("Forecast finish: 2026-11-22");
    const bad = (await client.callTool({ name: "metrics_report", arguments: { since: "last week" } })) as { isError?: boolean };
    expect(bad.isError).toBe(true);
    await client.close();
  });
});
