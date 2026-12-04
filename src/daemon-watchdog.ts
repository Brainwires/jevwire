/**
 * The MCP server's ten-second look at the daemon, and its heartbeat.
 *
 * `SessionStart` starts the daemon, which covers the normal case. This covers
 * the rest: the daemon was killed mid-session, it exited on its idle timer, it
 * crashed, or the user ran `/jev:daemon restart` — which deliberately only
 * stops, because it runs through the Bash tool and a daemon spawned from a
 * sandboxed process would inherit that sandbox. Something has to start the
 * replacement, and the MCP server is the one process in the picture that is
 * already long-lived, already unsandboxed, and already carries the plugin's
 * configuration in its environment.
 *
 * Each pass probes `/v1/health` — the port, never the state file, is the
 * authority on whether a daemon is up — and when nothing healthy answers, it
 * calls `ensureDaemon`, whatever the state file says and whatever the reason
 * the daemon left: an idle exit is not a reason to stay down while this
 * session is open. It also posts `/v1/heartbeat` once a minute, which is what
 * tells the daemon a session is open when nobody is typing, so it does not
 * idle out from under it in the first place.
 *
 * Three rules, all about not being a nuisance:
 *
 * - **Never block the MCP loop.** The interval is `unref`'d, so it cannot keep
 *   the process alive on its own, and one run never overlaps the next. Every
 *   error is swallowed and counted; nothing here is worth failing a tool call
 *   over. What it has to say goes to `daemon.log`, never to stdout.
 * - **Back off from a crash loop.** A daemon that dies right after every start
 *   is restarted after 5 s, 10 s, 20 s… up to 5 min between attempts, so it
 *   cannot turn into a spawn every ten seconds forever. A daemon that stayed up
 *   for `STABLE_MS` resets the count, so an ordinary exit is always answered on
 *   the next pass.
 * - **Do nothing unless asked.** It is off unless the manifest sets
 *   `JEV_PLUGIN_DAEMON=1`, so `npx @brainwires/jevwire` as a plain MCP server — no plugin,
 *   no hooks — never starts a daemon that would have no hooks to serve.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "./hooks/config.js";
import { loadHookConfig } from "./hooks/config.js";
import {
  ensureDaemon,
  isAlive,
  postHeartbeat,
  probeHealth,
  type EnsureOptions,
  type EnsureResult,
  type HeartbeatResult,
  type Probe,
} from "./hooks/daemon/control.js";
import { MCP_HEARTBEAT_MS } from "./hooks/daemon/protocol.js";
import { logDaemonLine, readDaemonState, type DaemonState } from "./hooks/daemon/state-file.js";

export const WATCHDOG_INTERVAL_MS = 10_000;

/** First backoff step after a restart that did not stick. */
export const BACKOFF_BASE_MS = 5_000;
/** Longest the watchdog will wait between two restart attempts. */
export const BACKOFF_MAX_MS = 5 * 60_000;
/**
 * A restart this long after the previous one starts the count again: the
 * daemon it replaced was up long enough to call it working, not crash-looping.
 * Longer than `BACKOFF_MAX_MS`, or two capped attempts would reset the count
 * between them and the backoff would start over at 5 s.
 */
export const STABLE_MS = 10 * 60_000;

export interface WatchdogStats {
  runs: number;
  failures: number;
  last: EnsureResult | undefined;
  /** Passes that found the daemon down and started (or replaced) it. */
  restarts: number;
  /** Restart attempts in a row, each within `STABLE_MS` of the one before. */
  streak: number;
  /** Passes that found it down and waited because of the backoff. */
  deferred: number;
  /** Epoch ms before which no restart is attempted. 0 when not backing off. */
  nextAttemptAt: number;
  heartbeats: number;
  lastHeartbeat: HeartbeatResult | undefined;
  /** Why the last restart was needed, as logged. */
  lastReason: string | undefined;
}

export interface WatchdogHandle {
  stop(): void;
  stats(): WatchdogStats;
  /** Run one pass now. Exported for the tests; the interval calls it too. */
  tick(): Promise<void>;
}

/** Everything the watchdog touches outside itself. The tests replace these. */
export interface WatchdogDeps {
  probe: (port: number) => Promise<Probe>;
  ensure: (options: EnsureOptions) => Promise<EnsureResult>;
  heartbeat: (port: number, env: Env, client: string) => Promise<HeartbeatResult>;
  readState: (dataDir: string) => DaemonState | undefined;
  isAlive: (pid: number) => boolean;
  bundleExists: (path: string) => boolean;
  log: (dataDir: string, line: string) => void;
  now: () => number;
}

const DEFAULT_DEPS: WatchdogDeps = {
  probe: (port) => probeHealth(port),
  ensure: ensureDaemon,
  heartbeat: postHeartbeat,
  readState: readDaemonState,
  isAlive,
  bundleExists: existsSync,
  // Into daemon.log only: the MCP server's stderr is Claude Code's to show.
  log: (dataDir, line) => logDaemonLine(dataDir, line, new Date(), false),
  now: () => Date.now(),
};

/**
 * Where the plugin's `hook.mjs` is.
 *
 * `JEV_PLUGIN_ROOT` is set by the manifest from `${CLAUDE_PLUGIN_ROOT}`;
 * `CLAUDE_PLUGIN_ROOT` itself is also exported to MCP subprocesses, so either
 * will do. A value that still contains `${` is an unsubstituted placeholder —
 * the same failure mode `loadConfig` already guards against for the API key —
 * and is ignored rather than turned into a path that cannot exist.
 */
export function resolveBundlePath(env: Env): string | undefined {
  for (const raw of [env.JEV_PLUGIN_ROOT, env.CLAUDE_PLUGIN_ROOT]) {
    const root = raw?.trim();
    if (root === undefined || root === "" || root.includes("${")) continue;
    const candidate = join(root, "dist", "hook.mjs");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Delay before the next attempt after `streak` attempts in a row: 5 s, 10 s, 20 s … 5 min. */
export function backoffDelay(streak: number): number {
  if (streak <= 0) return 0;
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.min(streak - 1, 30), BACKOFF_MAX_MS);
}

function ago(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Why the daemon is not answering, from the probe and the state file.
 *
 * For the log only: the decision to restart never depends on it. A clean exit
 * — idle, a signal — writes `stopped` with its reason; a crash that got as far
 * as the uncaught-exception handler does too; a SIGKILL or a segfault leaves
 * `running` behind with a dead pid.
 */
export function downReason(
  probe: Probe,
  state: DaemonState | undefined,
  alive: (pid: number) => boolean,
  now: number,
): string {
  if (probe.kind === "foreign") return "something that is not jev answers on the port";
  if (probe.kind === "silent") return "the port accepts connections but nothing answers health (hung)";
  if (state === undefined) return "no daemon has run in this data directory yet";
  switch (state.state) {
    case "stopped":
      return `the daemon stopped ${ago(now - state.updated_at)} ago (${state.stop_reason ?? "no reason recorded"})`;
    case "port-conflict":
      return "the last start found the port taken";
    case "running":
      return alive(state.pid)
        ? `pid ${state.pid} is alive but not listening`
        : `pid ${state.pid} died without recording a stop (a crash or a kill), last heartbeat ${ago(now - state.updated_at)} ago`;
  }
}

/**
 * Start watching, or return `undefined` if there is nothing to watch. The
 * server prints one line about it at startup; after that the watchdog writes
 * only to `daemon.log`.
 */
export function startDaemonWatchdog(
  env: Env = process.env,
  intervalMs: number = WATCHDOG_INTERVAL_MS,
  /** Passed straight to `ensureDaemon`. Raised only by the tests. */
  waitMs?: number,
  overrides: Partial<WatchdogDeps> = {},
): WatchdogHandle | undefined {
  if ((env.JEV_PLUGIN_DAEMON ?? "").trim() !== "1") return undefined;
  const bundlePath = resolveBundlePath(env);
  if (bundlePath === undefined) return undefined;

  const deps: WatchdogDeps = { ...DEFAULT_DEPS, ...overrides };
  const config = loadHookConfig(env);
  const client = `mcp:${process.pid}`;
  const log = (line: string): void => {
    try {
      deps.log(config.dataDir, `[jev-watchdog ${client}] ${line}`);
    } catch {
      // A log that cannot be written is not worth a failed tool call.
    }
  };

  const stats: WatchdogStats = {
    runs: 0,
    failures: 0,
    last: undefined,
    restarts: 0,
    streak: 0,
    deferred: 0,
    nextAttemptAt: 0,
    heartbeats: 0,
    lastHeartbeat: undefined,
    lastReason: undefined,
  };
  let lastAttemptAt: number | undefined;
  let lastBeatAt: number | undefined;
  let loggedDeferral = false;
  let loggedUnauthorized = false;
  let inFlight: Promise<void> | undefined;
  let stopped = false;

  const ensureOptions = (): EnsureOptions => ({
    dataDir: config.dataDir,
    port: config.daemonPort,
    bundlePath,
    env,
    ...(waitMs !== undefined ? { waitMs } : {}),
  });

  const beat = async (now: number): Promise<void> => {
    lastBeatAt = now;
    const result = await deps.heartbeat(config.daemonPort, env, client);
    stats.heartbeats += 1;
    stats.lastHeartbeat = result;
    if (result === "unauthorized" && !loggedUnauthorized) {
      loggedUnauthorized = true;
      log(
        "the daemon refused this session's heartbeat (it holds a different API key), so it cannot tell this " +
          "session is open; it will idle out and the next pass starts one with this session's key",
      );
    }
    if (result === "ok") loggedUnauthorized = false;
  };

  /** Attempt a (re)start and do the backoff bookkeeping. */
  const attempt = async (now: number, reason: string): Promise<EnsureResult> => {
    stats.streak = lastAttemptAt !== undefined && now - lastAttemptAt < STABLE_MS ? stats.streak + 1 : 1;
    lastAttemptAt = now;
    const delay = backoffDelay(stats.streak);
    stats.nextAttemptAt = now + delay;
    stats.lastReason = reason;
    loggedDeferral = false;

    if (!deps.bundleExists(bundlePath)) {
      log(`cannot restart the daemon: ${bundlePath} is gone (the plugin was updated or removed under this session); ${reason}; next try in ${ago(delay)}`);
      return "failed";
    }

    const result = await deps.ensure(ensureOptions());
    const repeat = stats.streak > 1 ? `; restart ${stats.streak} in a row, next allowed in ${ago(delay)}` : "";
    if (result === "started" || result === "replaced") {
      stats.restarts += 1;
      log(`${result} the daemon on 127.0.0.1:${config.daemonPort}: ${reason}${repeat}`);
    } else if (result === "failed" || result === "conflict") {
      log(
        `could not start the daemon (${result}): ${reason}; next try in ${ago(delay)}. ` +
          `If this repeats, the lines above this one in daemon.log say why.`,
      );
    }
    return result;
  };

  const pass = async (): Promise<void> => {
    stats.runs += 1;
    try {
      const now = deps.now();
      const probe = await deps.probe(config.daemonPort);
      let result: EnsureResult;

      if (probe.kind === "jev") {
        // Up. `ensureDaemon` still decides whether it is stale (an older
        // bundle, another protocol) and replaces it if so.
        result = await deps.ensure(ensureOptions());
        if (result === "replaced") {
          stats.restarts += 1;
          log(`replaced a stale daemon (older bundle or other protocol) on 127.0.0.1:${config.daemonPort}`);
        }
      } else if (now < stats.nextAttemptAt) {
        stats.deferred += 1;
        if (!loggedDeferral) {
          loggedDeferral = true;
          log(`daemon still down; backing off until the next attempt in ${ago(stats.nextAttemptAt - now)}`);
        }
        return;
      } else {
        const reason = downReason(probe, deps.readState(config.dataDir), deps.isAlive, now);
        result = await attempt(now, reason);
      }

      stats.last = result;
      if (result === "failed" || result === "conflict") {
        stats.failures += 1;
        return;
      }
      // Beat on a fresh daemon at once, so it knows about this session from
      // its first second, and otherwise once a minute.
      if (
        result === "started" ||
        result === "replaced" ||
        lastBeatAt === undefined ||
        deps.now() - lastBeatAt >= MCP_HEARTBEAT_MS
      ) {
        await beat(deps.now());
      }
    } catch {
      // Neither the probe nor `ensureDaemon` throws, but a watchdog that could
      // take the MCP server down with it would be worse than no watchdog.
      stats.failures += 1;
      stats.last = "failed";
    }
  };

  const tick = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    // A pass already running absorbs any tick that arrives during it.
    if (inFlight !== undefined) return inFlight;
    inFlight = pass().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  const timer = setInterval(() => void tick(), intervalMs);
  // The MCP server's stdio transport is what keeps the process alive. This must
  // never be the reason it stays up, or `npx @brainwires/jevwire | head` would hang.
  timer.unref();

  // The first pass runs immediately rather than after ten seconds: if the
  // daemon is already down when the server starts, waiting is pointless.
  void tick();

  return {
    stop: (): void => {
      stopped = true;
      clearInterval(timer);
    },
    stats: (): WatchdogStats => ({ ...stats }),
    tick,
  };
}
