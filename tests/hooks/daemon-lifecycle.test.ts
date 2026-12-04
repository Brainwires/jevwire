/**
 * Keeping the daemon up while a session is open, and saying why when it is not.
 *
 * The incident behind these tests: a session's MCP server ran for days while
 * its watchdog spawned `process.execPath` — a Node binary a Homebrew upgrade
 * had deleted — every ten seconds, each attempt failing with an ENOENT nobody
 * saw and each one truncating `daemon.log`. Meanwhile the daemon had exited on
 * its idle timer under a session that was merely quiet, and every Stop hook met
 * a refused connection.
 *
 * The watchdog and `Liveness` are driven with fake timers and injected
 * dependencies: no real wait here is longer than a process spawn. The tests
 * that do spawn use an ephemeral port, never 10522.
 */

import { closeSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BACKOFF_MAX_MS,
  backoffDelay,
  downReason,
  startDaemonWatchdog,
  STABLE_MS,
  type WatchdogDeps,
  type WatchdogHandle,
} from "../../src/daemon-watchdog.js";
import {
  ensureDaemon,
  heartbeatHeaders,
  isAlive,
  postHeartbeat,
  resolveNodePath,
  stopDaemon,
  type EnsureResult,
  type Probe,
} from "../../src/hooks/daemon/control.js";
import { Liveness } from "../../src/hooks/daemon/liveness.js";
import { createShutdown, describeError } from "../../src/hooks/daemon/main.js";
import { HEARTBEAT_TTL_MS, MCP_HEARTBEAT_MS } from "../../src/hooks/daemon/protocol.js";
import { SessionRegistry } from "../../src/hooks/daemon/registry.js";
import { startDaemon, type DaemonHandle } from "../../src/hooks/daemon/server.js";
import {
  daemonLogPath,
  emptyCounters,
  logDaemonLine,
  openLog,
  readDaemonState,
  writeDaemonState,
  type DaemonState,
} from "../../src/hooks/daemon/state-file.js";
import type { Deps } from "../../src/hooks/types.js";
import {
  cleanupDir,
  freePort,
  HOOK_BUNDLE,
  killTracked,
  tempDataDir,
  TEST_WAIT_MS,
  track,
  trackStateFilePid,
  waitUntil,
} from "./daemon-helpers.js";
import { makeDeps } from "./helpers.js";

const pluginRoot = new URL("../../plugin/", import.meta.url).pathname;
const MIN = 60_000;
const IDLE = 30 * MIN;

let dir: string;

beforeEach(() => {
  dir = tempDataDir("jev-life-");
});

afterEach(async () => {
  vi.useRealTimers();
  trackStateFilePid(dir);
  await killTracked();
  cleanupDir(dir);
});

// ---------------------------------------------------------------- liveness

describe("Liveness: the idle timer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
  });

  function make(sessions = 0, graceMs = 0): { liveness: Liveness; exits: string[] } {
    const exits: string[] = [];
    const liveness = new Liveness({
      idleMs: IDLE,
      graceMs,
      sessions: () => sessions,
      onExit: (reason) => exits.push(reason),
    });
    return { liveness, exits };
  }

  it("expires after the idle window with nothing arriving, and says so", () => {
    const { liveness, exits } = make();
    liveness.activity();
    vi.advanceTimersByTime(IDLE - 1);
    expect(exits).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(exits).toHaveLength(1);
    expect(exits[0]).toMatch(/^idle: no hook, session request or MCP heartbeat for 30m$/);
  });

  it("stays alive for hours while an MCP server beats every minute, with no hooks at all", () => {
    const { liveness, exits } = make();
    liveness.activity();
    for (let minute = 0; minute < 4 * 60; minute += 1) {
      vi.advanceTimersByTime(MCP_HEARTBEAT_MS);
      liveness.heartbeat("mcp:1");
    }
    expect(exits).toEqual([]);
    expect(liveness.liveClients()).toBe(1);
  });

  it("expires exactly one idle window after the heartbeats stop", () => {
    const { liveness, exits } = make();
    liveness.heartbeat("mcp:1");
    vi.advanceTimersByTime(10 * MIN);
    liveness.heartbeat("mcp:1");
    // The MCP server went away (its session closed, or it was killed).
    vi.advanceTimersByTime(IDLE - 1);
    expect(exits).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(exits).toHaveLength(1);
  });

  it("does not let a registered session whose SessionEnd never came keep it alive", () => {
    // The registry still holds a session; nothing has been heard from it.
    const { liveness, exits } = make(1);
    liveness.sessionStarted();
    vi.advanceTimersByTime(IDLE);
    expect(exits).toHaveLength(1);
  });

  it("forgets a client whose heartbeats stopped once the TTL passes", () => {
    const { liveness } = make();
    liveness.heartbeat("mcp:1");
    liveness.heartbeat("mcp:2");
    vi.advanceTimersByTime(HEARTBEAT_TTL_MS - 1000);
    liveness.heartbeat("mcp:2");
    vi.advanceTimersByTime(2000);
    expect(liveness.liveClients()).toBe(1);
  });

  it("exits a grace period after the last SessionEnd when no MCP server is beating", () => {
    const { liveness, exits } = make(0, MIN);
    liveness.sessionEnded();
    vi.advanceTimersByTime(MIN);
    expect(exits).toEqual(["the last session ended 1m ago"]);
  });

  it("waits out a still-beating MCP server after the last SessionEnd, then exits once it expires", () => {
    const { liveness, exits } = make(0, MIN);
    liveness.heartbeat("mcp:other-session");
    liveness.sessionEnded();
    vi.advanceTimersByTime(MIN);
    expect(exits).toEqual([]);
    // Its heartbeats stop: the grace check fires again after the TTL lapses.
    vi.advanceTimersByTime(HEARTBEAT_TTL_MS);
    expect(exits).toEqual(["the last session ended 1m ago"]);
  });

  it("goes quiet after close", () => {
    const { liveness, exits } = make();
    liveness.activity();
    liveness.close();
    liveness.heartbeat("mcp:1");
    vi.advanceTimersByTime(2 * IDLE);
    expect(exits).toEqual([]);
  });
});

// ------------------------------------------------------- the heartbeat route

describe("POST /v1/heartbeat", () => {
  const KEY = "sk-heartbeat-test";
  const handles: DaemonHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.close();
  });

  async function start(keys: string[] = [KEY]): Promise<DaemonHandle> {
    const deps = makeDeps(dir, { model: null, now: 1_700_000_000_000 });
    const handle = await startDaemon({
      port: 0,
      expectedKeys: keys,
      depsFor: (): Deps => deps,
      registry: new SessionRegistry(),
      onExitRequested: () => undefined,
      idleMs: 0,
      lastSessionGraceMs: 0,
    });
    handles.push(handle);
    return handle;
  }

  it("counts an authorized heartbeat and reports the client as live", async () => {
    const handle = await start();
    expect(await postHeartbeat(handle.port, { JEV_PLUGIN_API_KEY: KEY }, "mcp:42")).toBe("ok");
    expect(await postHeartbeat(handle.port, { TYPESAFE_API_KEY: KEY }, "mcp:43")).toBe("ok");
    expect(handle.stats().heartbeats).toBe(2);
    const health = (await (await fetch(`http://127.0.0.1:${handle.port}/v1/health`)).json()) as {
      mcp_clients: number;
    };
    expect(health.mcp_clients).toBe(2);
  });

  it("401s a heartbeat with the wrong key, and counts it as unauthorized", async () => {
    const handle = await start();
    expect(await postHeartbeat(handle.port, { JEV_PLUGIN_API_KEY: "sk-other" }, "mcp:42")).toBe("unauthorized");
    expect(handle.stats().heartbeats).toBe(0);
    expect(handle.stats().unauthorized).toBe(1);
  });

  it("says down when nothing listens", async () => {
    expect(await postHeartbeat(await freePort(), {}, "mcp:42")).toBe("down");
  });

  it("never sends an unsubstituted manifest placeholder as a key", () => {
    const headers = heartbeatHeaders({
      CLAUDE_PLUGIN_OPTION_API_KEY: "${user_config.api_key}",
      JEV_PLUGIN_API_KEY: "sk-real",
      TYPESAFE_API_KEY: "  ",
    });
    expect(headers.authorization).toBe("Bearer sk-real");
    expect(headers["x-jev-env-key"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------- watchdog

/**
 * A daemon the watchdog can only see through its probe and the state file,
 * like the real one. `start` is what `ensureDaemon` does when it spawns.
 */
class FakeDaemon {
  up = false;
  state: DaemonState | undefined;
  alivePids = new Set<number>();
  /** When true, a started daemon dies before the next probe: a crash loop. */
  crashOnStart = false;
  nextResult: EnsureResult | undefined;
  starts: number[] = [];
  beats = 0;
  private pid = 1000;

  probe = async (): Promise<Probe> =>
    this.up ? { kind: "jev", health: { pid: this.pid } as never } : { kind: "refused" };

  ensure = async (): Promise<EnsureResult> => {
    if (this.nextResult !== undefined) return this.nextResult;
    if (this.up) return "running";
    this.starts.push(Date.now());
    this.pid += 1;
    this.state = stateOf({ pid: this.pid, state: "running" });
    if (this.crashOnStart) {
      // Died right after answering health once: the state file still says running.
      return "started";
    }
    this.up = true;
    this.alivePids.add(this.pid);
    return "started";
  };

  heartbeat = async (): Promise<"ok" | "down"> => {
    if (!this.up) return "down";
    this.beats += 1;
    return "ok";
  };

  /** The daemon exits cleanly and records why, as `createShutdown` does. */
  stop(reason: string): void {
    this.up = false;
    this.alivePids.delete(this.pid);
    this.state = stateOf({ pid: this.pid, state: "stopped", stop_reason: reason });
  }

  /** SIGKILL or a segfault: gone, with `running` left in the state file. */
  kill(): void {
    this.up = false;
    this.alivePids.delete(this.pid);
  }

  deps(log: string[]): Partial<WatchdogDeps> {
    return {
      probe: this.probe,
      ensure: this.ensure,
      heartbeat: this.heartbeat,
      readState: () => this.state,
      isAlive: (pid) => this.alivePids.has(pid),
      log: (_dir, line) => log.push(line),
      now: () => Date.now(),
    };
  }
}

function stateOf(overrides: Partial<DaemonState>): DaemonState {
  return {
    pid: 1000,
    port: 10,
    version: "0.7.3",
    protocol: 1,
    bundle_path: HOOK_BUNDLE,
    bundle_mtime: 0,
    data_dir: dir,
    started_at: Date.now(),
    updated_at: Date.now(),
    state: "running",
    counters: emptyCounters(),
    restarts: 0,
    ...overrides,
  };
}

describe("the watchdog", () => {
  let daemon: FakeDaemon;
  let log: string[];
  let handle: WatchdogHandle | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    daemon = new FakeDaemon();
    log = [];
  });

  afterEach(() => {
    handle?.stop();
    handle = undefined;
  });

  function watch(extra: Partial<WatchdogDeps> = {}): WatchdogHandle {
    handle = startDaemonWatchdog(
      {
        JEV_PLUGIN_DAEMON: "1",
        JEV_PLUGIN_ROOT: pluginRoot,
        CLAUDE_PLUGIN_DATA: dir,
        JEV_DAEMON_PORT: "10",
      },
      10_000,
      undefined,
      { ...daemon.deps(log), ...extra },
    );
    expect(handle).toBeDefined();
    return handle!;
  }

  /** Advance until the fake daemon is up, returning how long it took. */
  async function timeToRecovery(limitMs = 10 * MIN): Promise<number> {
    const from = Date.now();
    while (!daemon.up) {
      if (Date.now() - from > limitMs) throw new Error("the watchdog never brought it back");
      await vi.advanceTimersByTimeAsync(1000);
    }
    return Date.now() - from;
  }

  it("starts it on the first pass and then sends a heartbeat", async () => {
    const h = watch();
    await vi.advanceTimersByTimeAsync(0);
    expect(daemon.up).toBe(true);
    expect(h.stats().last).toBe("started");
    expect(daemon.beats).toBe(1);
    expect(log.at(-1)).toMatch(/started the daemon .*no daemon has run in this data directory yet/);
  });

  it("restarts it within 30 s of an idle shutdown, though the state file says stopped", async () => {
    watch();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(40 * MIN);

    daemon.stop("idle: no hook, session request or MCP heartbeat for 30m");
    expect(await timeToRecovery()).toBeLessThanOrEqual(30_000);
    expect(log.at(-1)).toMatch(/started the daemon .*the daemon stopped \d+s ago \(idle: no hook/);
  });

  it("restarts it within 30 s of a crash that recorded its reason", async () => {
    watch();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    daemon.stop("uncaught exception: boom");
    expect(await timeToRecovery()).toBeLessThanOrEqual(30_000);
    expect(log.at(-1)).toMatch(/\(uncaught exception: boom\)/);
  });

  it("restarts it within 30 s of a SIGKILL that left the state file saying running", async () => {
    watch();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    daemon.kill();
    expect(await timeToRecovery()).toBeLessThanOrEqual(30_000);
    expect(log.at(-1)).toMatch(/pid \d+ died without recording a stop \(a crash or a kill\)/);
  });

  it("probes the port rather than trusting a state file that says running", async () => {
    watch();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    daemon.kill();
    daemon.alivePids.add(daemon.state!.pid); // the pid was even reused by something else
    expect(await timeToRecovery()).toBeLessThanOrEqual(30_000);
  });

  it("backs off from a crash loop, 5 s doubling to a 5 min cap, and logs every attempt", async () => {
    daemon.crashOnStart = true;
    const h = watch();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30 * MIN);

    const gaps = daemon.starts.slice(1).map((t, i) => t - (daemon.starts[i] as number));
    // The 10 s tick is the floor, so the 5 s and 10 s steps land on it.
    expect(gaps.slice(0, 7)).toEqual([10_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000]);
    expect(Math.max(...gaps)).toBe(BACKOFF_MAX_MS);
    // Over 30 minutes that is a dozen spawns, not 180.
    expect(daemon.starts.length).toBeLessThan(15);
    expect(h.stats().deferred).toBeGreaterThan(0);
    expect(log.filter((l) => l.includes("started the daemon"))).toHaveLength(daemon.starts.length);
    expect(log.some((l) => /restart \d+ in a row, next allowed in 5m/.test(l))).toBe(true);
  });

  it("starts the count again once a daemon stayed up for STABLE_MS", async () => {
    daemon.crashOnStart = true;
    const h = watch();
    await vi.advanceTimersByTimeAsync(3 * MIN);
    expect(h.stats().streak).toBeGreaterThan(3);

    // It finally stays up, for longer than the stable window, then is killed.
    daemon.crashOnStart = false;
    await timeToRecovery();
    await vi.advanceTimersByTimeAsync(STABLE_MS + MIN);
    daemon.kill();
    expect(await timeToRecovery()).toBeLessThanOrEqual(30_000);
    expect(h.stats().streak).toBe(1);
  });

  it("backs off after failures too, and says so", async () => {
    daemon.nextResult = "failed";
    const h = watch();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(h.stats().failures).toBeGreaterThan(2);
    expect(h.stats().failures).toBeLessThan(10);
    expect(log[0]).toMatch(/could not start the daemon \(failed\): .*next try in 5s/);
    expect(log.some((l) => l.includes("backing off"))).toBe(true);
  });

  it("does not spawn a bundle that has disappeared, and says why", async () => {
    const h = watch({ bundleExists: () => false });
    await vi.advanceTimersByTimeAsync(0);
    expect(daemon.starts).toEqual([]);
    expect(h.stats().last).toBe("failed");
    expect(log[0]).toMatch(/hook\.mjs is gone/);
  });

  it("beats once a minute while the daemon is up", async () => {
    watch();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    // One at start, then one per minute, each landing on a 10 s tick.
    expect(daemon.beats).toBe(11);
  });

  it("logs once, not every minute, when the daemon refuses the heartbeat", async () => {
    watch({ heartbeat: async () => "unauthorized" });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(log.filter((l) => l.includes("refused this session's heartbeat"))).toHaveLength(1);
  });

  it("orders the backoff steps", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 40].map(backoffDelay)).toEqual([
      5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000,
    ]);
    expect(backoffDelay(0)).toBe(0);
  });

  it("explains a hung or foreign port without touching the state file", () => {
    const now = Date.now();
    expect(downReason({ kind: "silent" }, undefined, () => true, now)).toMatch(/hung/);
    expect(downReason({ kind: "foreign" }, undefined, () => true, now)).toMatch(/not jev/);
    expect(downReason({ kind: "refused" }, stateOf({ state: "stopped" }), () => false, now)).toMatch(
      /no reason recorded/,
    );
  });
});

// ------------------------------------------------- spawning, and the node binary

describe("the node binary the daemon is spawned with", () => {
  it("is this process's own while it exists", () => {
    expect(resolveNodePath({ PATH: "/a:/b" }, "/live/node", (p) => p === "/live/node")).toBe("/live/node");
  });

  it("falls back to the first node on PATH once an upgrade deleted it", () => {
    const present = new Set(["/b/node", "/c/node"]);
    expect(resolveNodePath({ PATH: "/a:/b:/c" }, "/opt/homebrew/Cellar/node/26.13.0_2/bin/node", (p) => present.has(p))).toBe(
      "/b/node",
    );
  });

  it("leaves the search to spawn when PATH has none", () => {
    expect(resolveNodePath({ PATH: "" }, "/gone/node", () => false)).toBe("node");
  });
});

describe("a spawn that cannot start", () => {
  it("fails fast and writes the error to daemon.log instead of swallowing it", async () => {
    const port = await freePort();
    const started = Date.now();
    const result = await ensureDaemon({
      dataDir: dir,
      port,
      bundlePath: HOOK_BUNDLE,
      env: { PATH: process.env.PATH ?? "", CLAUDE_PLUGIN_DATA: dir },
      nodePath: "/nonexistent/bin/node",
      waitMs: TEST_WAIT_MS,
    });
    expect(result).toBe("failed");
    // It gave up on the spawn error, not on the 10 s budget.
    expect(Date.now() - started).toBeLessThan(TEST_WAIT_MS);
    expect(readFileSync(daemonLogPath(dir), "utf8")).toMatch(
      /\[jev\] could not start the daemon: spawn \/nonexistent\/bin\/node ENOENT/,
    );
  }, 30_000);
});

// ------------------------------------------------------- the shutdown reason

describe("the shutdown reason", () => {
  it("goes to the log twice, to the state file, and then the process exits", async () => {
    const lines: string[] = [];
    const written: string[] = [];
    let exited = 0;
    let closed = 0;
    const fakeHandle = {
      port: 1,
      startedAt: 0,
      stats: emptyCounters,
      close: async () => {
        closed += 1;
      },
    } satisfies DaemonHandle;
    const shutdown = createShutdown({
      log: (line) => lines.push(line),
      handle: () => fakeHandle,
      writeStopped: (_h, reason) => written.push(reason),
      exit: () => (exited += 1),
      drainMs: 10,
    });

    const reason = "idle: no hook, session request or MCP heartbeat for 30m";
    await Promise.all([shutdown(reason), shutdown("SIGTERM")]);
    expect(lines).toEqual([`stopping (${reason})`, `stopped (${reason})`]);
    expect(written).toEqual([reason]);
    expect(closed).toBe(1);
    expect(exited).toBe(1);
  });

  it("keeps an error's stack", () => {
    const error = new Error("boom");
    expect(describeError(error)).toContain("at ");
    expect(describeError("plain")).toBe("plain");
  });

  it("is in daemon.log and the state file after a real daemon is stopped, and survives the next spawn", async () => {
    const port = await freePort();
    const options = {
      dataDir: dir,
      port,
      bundlePath: HOOK_BUNDLE,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", CLAUDE_PLUGIN_DATA: dir },
      waitMs: TEST_WAIT_MS,
    };
    expect(await ensureDaemon(options)).toBe("started");
    const first = readDaemonState(dir)?.pid as number;
    track(first);
    expect(await stopDaemon(dir, port, TEST_WAIT_MS)).toBe("stopped");
    await waitUntil(() => !isAlive(first), "the daemon to exit");

    const state = readDaemonState(dir);
    expect(state?.state).toBe("stopped");
    expect(state?.stop_reason).toBe("SIGTERM");
    expect(readFileSync(daemonLogPath(dir), "utf8")).toMatch(/\[jev-daemon\] stopped \(SIGTERM\)/);

    // The next spawn appends rather than erasing the line that says why.
    expect(await ensureDaemon(options)).toBe("started");
    track(readDaemonState(dir)?.pid);
    const log = readFileSync(daemonLogPath(dir), "utf8");
    expect(log).toMatch(/stopped \(SIGTERM\)[\s\S]*listening on 127\.0\.0\.1/);
  }, 40_000);
});

describe("daemon.log", () => {
  it("appends a timestamped line", () => {
    logDaemonLine(dir, "first", new Date(0), false);
    logDaemonLine(dir, "second", new Date(1000), false);
    expect(readFileSync(daemonLogPath(dir), "utf8")).toBe(
      "1970-01-01T00:00:00.000Z first\n1970-01-01T00:00:01.000Z second\n",
    );
  });

  it("is opened for append under the cap and truncated over it", () => {
    writeFileSync(daemonLogPath(dir), "x".repeat(100));
    const fd = openLog(dir, 1000);
    expect(fd).toBeGreaterThan(-1);
    writeFileSync(fd, "y");
    closeSync(fd);
    expect(statSync(daemonLogPath(dir)).size).toBe(101);

    const big = openLog(dir, 50);
    writeFileSync(big, "z");
    closeSync(big);
    expect(readFileSync(daemonLogPath(dir), "utf8")).toBe("z");
  });

  it("round-trips stop_reason through the state file", () => {
    writeDaemonState(dir, stateOf({ state: "stopped", stop_reason: "SIGINT" }));
    expect(readDaemonState(dir)?.stop_reason).toBe("SIGINT");
    writeDaemonState(dir, stateOf({ state: "running" }));
    expect(readDaemonState(dir)?.stop_reason).toBeUndefined();
  });
});
