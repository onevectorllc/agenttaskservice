#!/usr/bin/env node
// Copyright (c) 2026 OneVector LLC
// SPDX-License-Identifier: MIT
import { closeSync, openSync, realpathSync, writeSync } from "node:fs";
import type { Server } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CLIENT_USAGE, runClient } from "./client/commands.js";
import { runInit } from "./client/init.js";
import { runMetrics } from "./client/metrics.js";
import { isLoopback, isPrivateAddress, loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { startServer, startUi } from "./server.js";
import { Store, TaskError } from "./store.js";

const USAGE = `agenttaskservice <command>

Server commands:
  serve                         Start the server (and the web UI when [ui] is enabled)
  token add <name>              Create a client token (shown once)
  token pair [--name N]         Create a one-time pairing code for a new machine (10 minutes)
  token list                    List tokens with last-used time
  token revoke <name>           Revoke a token
  project add <id> [--name N] [--description D] [--alias A ...]
  project list                  List projects
  metrics list                  Projects with shared metrics: lines stored, last push
  metrics opt-in <project> --titles on|off
                                Keep titles, notes and reasons for this project (off by default)
  metrics reset <project>       Forget a project's metrics so it can push its history again

Options:
  --config <path>               Config file (default: $XDG_CONFIG_HOME/agenttaskservice/server.toml)

${CLIENT_USAGE}`;

const SERVER_COMMANDS = new Set(["serve", "token", "project", "metrics"]);

/** Entry point for every command. Client commands are async; server ones are not. */
export async function main(argv: string[], out: (s: string) => void = console.log): Promise<number> {
  const cmd = argv.find((a) => !a.startsWith("-"));
  if (cmd === "init") return runInit(argv.slice(argv.indexOf("init") + 1), out);
  if (cmd === "metrics") {
    // sync, status and calibration talk to a server; list, opt-in and reset run on it.
    const rest = argv.slice(argv.indexOf("metrics") + 1);
    const sub = rest.find((a) => !a.startsWith("-"));
    if (sub === "sync" || sub === "status" || sub === "calibration") return runMetrics(rest, out);
  }
  if (cmd && !SERVER_COMMANDS.has(cmd)) {
    const code = await runClient(argv, out);
    if (code !== undefined) return code;
  }
  return run(argv, out);
}

export interface RunHooks {
  /** Called with the listening server after `serve` starts (used by tests). */
  onServer?: (server: Server) => void;
  /** Called with the web UI server when it starts (used by tests). */
  onUi?: (server: Server) => void;
}

export function run(argv: string[], out: (s: string) => void = console.log, hooks: RunHooks = {}): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      name: { type: "string" },
      description: { type: "string" },
      alias: { type: "string", multiple: true },
      titles: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, sub, arg] = positionals;
  if (values.help || !cmd) {
    out(USAGE);
    return cmd ? 0 : 1;
  }

  const cfg = loadConfig(values.config);
  const store = new Store(openDb(join(cfg.dataDir, "agenttaskservice.db")), { leaseMs: cfg.leaseHours * 3_600_000 });

  try {
    if (cmd === "serve") {
      if (store.countActiveTokens() === 0) {
        // Never print the token: service managers keep stdout in their logs.
        const file = join(cfg.dataDir, "admin-token");
        // "wx": never follow or overwrite an existing file or symlink.
        let fd: number;
        try {
          fd = openSync(file, "wx", 0o600);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
          out(`error: no active tokens, and an old admin token file is in the way: ${file}`);
          out("Its token no longer works. Delete that file and run serve again to create a new admin token.");
          return 1;
        }
        try {
          writeSync(fd, `${store.addToken("admin")}\n`);
        } finally {
          closeSync(fd);
        }
        out(`No tokens yet. Created the 'admin' token and saved it to ${file} (readable only by you).`);
        out("Copy it somewhere safe, then delete that file.");
      }
      if (!isLoopback(cfg.host) && !cfg.tlsCert) {
        console.warn(`warning: listening on ${cfg.host} without TLS. Use a TLS reverse proxy or set tls.cert and tls.key.`);
      }
      const server = startServer(store, cfg);
      hooks.onServer?.(server);
      out(`agenttaskservice listening on ${cfg.tlsCert ? "https" : "http"}://${cfg.host}:${cfg.port} (data: ${cfg.dataDir})`);
      if (cfg.ui) {
        if (!isPrivateAddress(cfg.ui.host)) {
          console.warn(`warning: the web UI listens on ${cfg.ui.host}, which is not a loopback or private address. Keep it on your local network.`);
        }
        const ui = startUi(store, cfg)!;
        hooks.onUi?.(ui);
        out(`web UI on ${cfg.tlsCert ? "https" : "http"}://${cfg.ui.host}:${cfg.ui.port}/ui/ (keep this port off any public route)`);
      }
      return 0;
    }
    if (cmd === "token" && sub === "add" && arg) {
      out(store.addToken(arg));
      return 0;
    }
    if (cmd === "token" && sub === "pair") {
      const p = store.createPairing("cli", { name: values.name });
      out(`Pairing code: ${p.code} (single use, valid until ${p.expires_at})`);
      out(`On the new machine: agenttaskservice init --url <server URL> --pair ${p.code}${values.name ? "" : " --name <machine>"}`);
      return 0;
    }
    if (cmd === "token" && sub === "list") {
      for (const t of store.listTokens()) {
        const state = t.revoked_at ? `revoked ${t.revoked_at}` : `last used ${t.last_used_at ?? "never"}`;
        out(`${t.name}\tcreated ${t.created_at}\t${state}`);
      }
      return 0;
    }
    if (cmd === "token" && sub === "revoke" && arg) {
      if (!store.revokeToken(arg)) {
        out(`No active token named ${arg}`);
        return 1;
      }
      out(`Revoked ${arg}`);
      return 0;
    }
    if (cmd === "project" && sub === "add" && arg) {
      const p = store.upsertProject({ id: arg, name: values.name, description: values.description, aliases: values.alias });
      out(`${p.id}\t${p.name}\t${p.description}`);
      return 0;
    }
    if (cmd === "project" && sub === "list") {
      for (const p of store.listProjects()) out(`${p.id}\t${p.name}\t${p.description}`);
      return 0;
    }
    if (cmd === "metrics" && sub === "list") {
      for (const p of store.metrics.listProjects()) {
        out(`${p.project}\t${p.lines} lines\tlast push ${p.last_push}\ttitles ${store.metrics.sendTitles(p.project) ? "on" : "off"}`);
      }
      return 0;
    }
    if (cmd === "metrics" && sub === "opt-in" && arg && (values.titles === "on" || values.titles === "off")) {
      const { stripped } = store.metrics.setSendTitles(arg, values.titles === "on");
      out(`${arg}: titles, notes and reasons ${values.titles === "on" ? "kept from now on" : `dropped from now on (removed from ${stripped} stored lines)`}`);
      return 0;
    }
    if (cmd === "metrics" && sub === "reset" && arg) {
      out(`${arg}: removed ${store.metrics.reset(arg)} metrics lines. The project's next sync pushes its whole history.`);
      return 0;
    }
    out(USAGE);
    return 1;
  } catch (e) {
    if (e instanceof TaskError) {
      out(`error: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(`error: ${e instanceof Error ? e.message : e}`);
      process.exitCode = 1;
    },
  );
}
