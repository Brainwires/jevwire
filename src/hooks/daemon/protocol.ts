/**
 * Constants the daemon, its control plane and the hook config all need.
 *
 * They live in their own module for one boring reason: `config.ts` needs the
 * default port, and `server.ts` needs `Deps`, which comes from `types.ts`,
 * which comes from `config.ts`. Declaring the port in `server.ts` and importing
 * it into `config.ts` would close that loop, and a `const` read across an ESM
 * cycle can be in its temporal dead zone at the wrong moment. `server.ts`
 * re-exports `DEFAULT_PORT` and `PROTOCOL` so callers can keep importing them
 * from where the design says they live.
 */

/**
 * Loopback port. Fixed rather than configurable in practice: `hooks.json` can
 * interpolate environment variables into *headers* only, so the URL's port is a
 * literal in the manifest and `JEV_DAEMON_PORT` exists for tests and for a
 * hand-wired install.
 */
export const DEFAULT_PORT = 10522;

/**
 * Wire version. Bumped when the request or response shape changes in a way an
 * older daemon would get wrong; `ensureDaemon` replaces a daemon whose health
 * reports a different number, which is how a plugin update takes effect without
 * the user restarting anything.
 */
export const PROTOCOL = 1;

/** Largest hook payload accepted. A tool result can be big; 4 MB is not. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * No hook, session request or MCP heartbeat for this long and the daemon exits
 * rather than sit resident.
 */
export const DEFAULT_IDLE_MS = 30 * 60 * 1000;

/**
 * How often each MCP server tells the daemon its session is still there.
 *
 * A session can sit with no hook traffic for longer than the idle window (the
 * user went to lunch), and a daemon that idled out under it would turn the
 * session's next Stop into a connection error. The heartbeat is what lets the
 * idle timer tell "nobody is here" from "somebody is here and quiet".
 */
export const MCP_HEARTBEAT_MS = 60 * 1000;

/**
 * A heartbeat counts its client as live for this long. Three missed beats, so
 * one slow beat does not end a session, and a session whose MCP server is gone
 * (its SessionEnd never arrived) stops counting within minutes.
 */
export const HEARTBEAT_TTL_MS = 3 * MCP_HEARTBEAT_MS;

/** `daemon.log` is appended to, and truncated once it passes this size. */
export const LOG_MAX_BYTES = 1024 * 1024;

/** After the last session ends, wait this long before exiting. */
export const LAST_SESSION_GRACE_MS = 60 * 1000;

/** How often the daemon rewrites `daemon.json`. */
export const HEARTBEAT_MS = 15 * 1000;

/** A `daemon.lock` older than this, or held by a dead pid, is stale. */
export const LOCK_STALE_MS = 30 * 1000;

/** Health probe budget. Short: this runs inside a SessionStart hook. */
export const PROBE_TIMEOUT_MS = 300;

/** How long `ensureDaemon` waits for a port to free, or for a new daemon. */
export const WAIT_MS = 2000;
