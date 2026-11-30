// Copyright (c) 2026 OneVector LLC
// SPDX-License-Identifier: MIT
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_LINES_PER_PUSH, METRIC_FILES } from "./metrics.js";
import { buildReport, reportMarkdown } from "./report.js";
import { Store, TaskError, type Status } from "./store.js";

const STATUSES = ["open", "claimed", "done", "rejected", "cancelled"] as const;
const project = z.string().min(1).max(64).describe("Your project id (the caller), e.g. 'video-studio'");
const taskId = z.string().min(1).max(32).describe("Task id, e.g. 'T-0042'");
const version = z.number().int().positive().describe("The task version you last read; a stale version is refused");
const session = z.string().max(64).optional().describe("Optional label for this session; use the same one you claimed with");

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

function ok(value: unknown): Result {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function wrap<A>(fn: (args: A) => unknown): (args: A) => Promise<Result> {
  return async (args: A) => {
    try {
      return ok(fn(args));
    } catch (e) {
      if (e instanceof TaskError) {
        return { content: [{ type: "text", text: JSON.stringify({ error: e.code, message: e.message, details: e.details }, null, 2) }], isError: true };
      }
      console.error("tool failed:", e instanceof Error ? e.message : e);
      return { content: [{ type: "text", text: JSON.stringify({ error: "internal", message: "Internal error" }) }], isError: true };
    }
  };
}

/** One MCP server per request; `actor` is the authenticated token name. */
export function createMcpServer(store: Store, actor: string): McpServer {
  const server = new McpServer({ name: "agenttaskservice", version: "0.1.0" });

  server.registerTool(
    "create_task",
    {
      description: "Hand a TODO to another project. Use list_projects to find valid receivers.",
      inputSchema: {
        project,
        to_project: z.string().min(1).max(64).describe("Receiving project id or alias"),
        title: z.string().min(1).max(200),
        body: z.string().max(20000).optional().describe("Markdown: context, acceptance criteria, links"),
        priority: z.number().int().min(1).max(3).optional().describe("1 high, 2 normal (default), 3 low"),
        client_key: z.string().min(8).max(128).optional().describe("Your own unique key; retrying with the same key never duplicates"),
        parent_id: z.string().max(32).optional(),
      },
    },
    wrap((a) => {
      const { task, created } = store.createTask(actor, { ...a, from_project: a.project });
      return { created, task };
    }),
  );

  server.registerTool(
    "list_my_tasks",
    {
      description: "Inbox: tasks other projects sent to your project (default: open and claimed).",
      inputSchema: { project, status: z.array(z.enum(STATUSES)).optional() },
    },
    wrap((a) => {
      store.ensureProject(a.project);
      return { tasks: store.listInbox(a.project, a.status as Status[] | undefined) };
    }),
  );

  server.registerTool(
    "list_sent_tasks",
    {
      description: "Outbox: tasks your project asked others for, with their status.",
      inputSchema: { project, status: z.array(z.enum(STATUSES)).optional() },
    },
    wrap((a) => {
      store.ensureProject(a.project);
      return { tasks: store.listSent(a.project, a.status as Status[] | undefined) };
    }),
  );

  server.registerTool(
    "get_task",
    { description: "A task with its full event history.", inputSchema: { task_id: taskId } },
    wrap((a) => store.getTask(a.task_id)),
  );

  server.registerTool(
    "claim_task",
    {
      description: "Take a task before working on it. The claim lasts a few hours; add_note renews it.",
      inputSchema: { project, task_id: taskId, version, session },
    },
    wrap((a) => ({ task: store.claimTask(actor, a.project, a.task_id, a.version, a.session) })),
  );

  server.registerTool(
    "add_note",
    {
      description: "Add a progress note to a task. Renews the claim when you hold it.",
      inputSchema: { task_id: taskId, text: z.string().min(1).max(20000), session },
    },
    wrap((a) => ({ task: store.addNote(actor, a.task_id, a.text, a.session) })),
  );

  server.registerTool(
    "release_task",
    {
      description: "Give a claimed task back so it is open again.",
      inputSchema: { project, task_id: taskId, version, session },
    },
    wrap((a) => ({ task: store.releaseTask(actor, a.project, a.task_id, a.version, a.session) })),
  );

  server.registerTool(
    "complete_task",
    {
      description: "Mark a task done. The result should say what was done and link any PR.",
      inputSchema: { project, task_id: taskId, version, result: z.string().min(1).max(20000), session },
    },
    wrap((a) => ({ task: store.completeTask(actor, a.project, a.task_id, a.version, a.result, a.session) })),
  );

  server.registerTool(
    "reject_task",
    {
      description: "Receiver: hand a task back with a reason (wrong project, won't do); while it is claimed, only the claim holder can. Sender: cancel your own task, even if it is claimed.",
      inputSchema: { project, task_id: taskId, version, reason: z.string().min(1).max(20000), session },
    },
    wrap((a) => ({ task: store.rejectTask(actor, a.project, a.task_id, a.reason, a.version, a.session) })),
  );

  server.registerTool(
    "list_projects",
    { description: "Projects that can receive tasks, with one-line descriptions.", inputSchema: {} },
    wrap(() => ({ projects: store.listProjects() })),
  );

  // ---- shared delivery metrics ----

  server.registerTool(
    "record_metrics",
    {
      description:
        "Push lines of your project's docs/metrics files (tasks, forecasts or phases) to the shared store. " +
        "Each line carries seq, its line number in its file. Resending a seq the store has is ignored, so retries are safe. " +
        "Only numbers, ids, sizes, kinds and times are kept; titles, notes and reasons only if the server owner opted the project in. " +
        "Returns the highest seq stored per file: record it in docs/metrics/sync.json.",
      inputSchema: {
        project,
        file: z.enum(METRIC_FILES).describe("Which metrics file the lines come from"),
        lines: z
          .array(z.record(z.string(), z.unknown()))
          .max(MAX_LINES_PER_PUSH)
          .describe("The lines, each a JSON object from the file plus seq (1 = first line)"),
      },
    },
    wrap((a) => store.metrics.push(actor, a.project, a.file, a.lines)),
  );

  server.registerTool(
    "metrics_status",
    {
      description: "The highest seq the shared store has per metrics file for your project. Push every line after it.",
      inputSchema: { project },
    },
    wrap((a) => store.metrics.status(a.project)),
  );

  server.registerTool(
    "metrics_calibration",
    {
      description:
        "Cross-project estimating data from finished tasks: median and P90 hours, count, bias (actual / ETA) and projects, for a size and kind " +
        "(falls back to size alone when fewer than 3 tasks share the kind). Use it when your project has fewer than 3 similar finished tasks, " +
        "and record eta_basis as returned. Without size, returns the whole size-and-kind table.",
      inputSchema: {
        size: z.string().max(16).optional().describe("Task size, e.g. S, M or L"),
        kind: z.string().max(32).optional().describe("feature, bug, CR, refactor, docs, test or ops"),
        exclude_project: z.string().max(64).optional().describe("Leave this project out (usually your own)"),
      },
    },
    wrap((a) =>
      a.size
        ? store.metrics.calibration({ size: a.size, kind: a.kind, exclude_project: a.exclude_project })
        : { table: store.metrics.calibrationTable({ exclude_project: a.exclude_project }) },
    ),
  );

  server.registerTool(
    "metrics_report",
    {
      description:
        "Cross-project delivery report as markdown tables: summary, per-project comparison, ETA vs actual per task, accuracy over time, " +
        "planned vs actual by phase, burn-up (one project), where time went, tokens, warnings. The LAN web UI shows the same with charts.",
      inputSchema: {
        projects: z.array(z.string().max(64)).max(100).optional().describe("Project ids (default: all)"),
        since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD, inclusive"),
        until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD, inclusive"),
      },
    },
    async (a) => {
      try {
        const q = { projects: a.projects, since: a.since, until: a.until };
        const lines = store.metrics.lines(a.projects);
        return { content: [{ type: "text" as const, text: reportMarkdown(buildReport(lines, q)) }] };
      } catch (e) {
        console.error("tool failed:", e instanceof Error ? e.message : e);
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: "internal", message: "Internal error" }) }], isError: true };
      }
    },
  );

  return server;
}
