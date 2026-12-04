/**
 * When the daemon may exit.
 *
 * The rule is "exit when nobody is using it", and the hard part is "nobody".
 * Until 0.7.3 it meant "no hook request for 30 minutes", which is also what a
 * session looks like while its user is away from the keyboard: the daemon left,
 * and the session's next Stop hook met a refused connection that Claude Code
 * shows as a hook error. So activity now has three sources:
 *
 * - **hook traffic** and the session routes, as before;
 * - **MCP heartbeats** — each session's MCP server posts `/v1/heartbeat` every
 *   minute for as long as the session is open, which is exactly the signal a
 *   quiet session lacked;
 * - and **not** the session registry on its own. A session that registered at
 *   SessionStart and whose SessionEnd never arrived (a crash, a closed
 *   terminal) would otherwise keep the daemon resident forever. A registered
 *   session keeps it alive by sending hooks or by its MCP server beating, and
 *   both of those stop when the session does.
 *
 * Health probes still do not count: the watchdog probes every ten seconds, and
 * counting that would make the idle timer decorative.
 *
 * Kept apart from `server.ts` so the clock can be faked without faking the
 * sockets underneath an HTTP server.
 */

import { HEARTBEAT_TTL_MS } from "./protocol.js";

export interface LivenessOptions {
  /** No activity for this long and `onExit` fires. 0 or less disables it. */
  idleMs: number;
  /** After the last session ends, wait this long. 0 or less disables it. */
  graceMs: number;
  /** A heartbeat keeps its client live for this long. */
  heartbeatTtlMs?: number;
  /** How many sessions the registry holds right now. */
  sessions: () => number;
  /** Called once per expiry with a reason for the log. The caller owns the exit. */
  onExit: (reason: string) => void;
  now?: () => number;
}

function minutes(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

export class Liveness {
  private readonly options: LivenessOptions;
  private readonly ttl: number;
  private readonly now: () => number;
  private readonly clients = new Map<string, number>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(options: LivenessOptions) {
    this.options = options;
    this.ttl = options.heartbeatTtlMs ?? HEARTBEAT_TTL_MS;
    this.now = options.now ?? ((): number => Date.now());
  }

  /** A hook or a session request arrived. Restarts the idle clock. */
  activity(): void {
    if (this.closed || this.options.idleMs <= 0) return;
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.closed) return;
      this.options.onExit(
        `idle: no hook, session request or MCP heartbeat for ${minutes(this.options.idleMs)}`,
      );
    }, this.options.idleMs);
  }

  /** An MCP server says its session is still open. */
  heartbeat(clientId: string): void {
    if (this.closed) return;
    this.clients.set(clientId, this.now());
    this.activity();
  }

  /** Clients that have beaten within the TTL. Forgets the rest. */
  liveClients(): number {
    const cutoff = this.now() - this.ttl;
    for (const [id, seen] of this.clients) {
      if (seen < cutoff) this.clients.delete(id);
    }
    return this.clients.size;
  }

  sessionStarted(): void {
    this.clearGrace();
    this.activity();
  }

  /**
   * A session ended. When it was the last, wait out the grace period and exit
   * — unless an MCP server is still beating, which means a session the
   * registry does not know about (one that started under a previous daemon) is
   * still open. Then check again after another grace period, so the exit comes
   * once that client's heartbeats have expired rather than 30 minutes later.
   */
  sessionEnded(): void {
    this.activity();
    if (this.options.sessions() === 0) this.armGrace();
  }

  close(): void {
    this.closed = true;
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.clearGrace();
  }

  private clearGrace(): void {
    if (this.graceTimer !== undefined) {
      clearTimeout(this.graceTimer);
      this.graceTimer = undefined;
    }
  }

  private armGrace(): void {
    this.clearGrace();
    if (this.closed || this.options.graceMs <= 0) return;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined;
      if (this.closed || this.options.sessions() !== 0) return;
      if (this.liveClients() > 0) {
        this.armGrace();
        return;
      }
      this.options.onExit(`the last session ended ${minutes(this.options.graceMs)} ago`);
    }, this.options.graceMs);
  }
}
