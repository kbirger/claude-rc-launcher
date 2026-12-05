import type { Server } from "bun";

/**
 * Bun closes a request that sends nothing for `idleTimeout` seconds (10 by default). `POST /update` downloads two
 * release assets and runs `--version` before it answers, and the hub waits up to 180 s for a node
 * (`UPDATE_TIMEOUT_MS` in hosts/api/constants.ts). So the update routes, and only those, get this longer limit. It is above 180 s
 * and below Bun's maximum of 255 s.
 */
export const UPDATE_IDLE_TIMEOUT_SECONDS = 190;

/** `/api/update` on a node, `/api/hosts/<host>/update` and `/cli/api/hosts/<host>/update` on the hub. */
const UPDATE_PATH_RE = /^\/(?:cli\/)?api\/(?:hosts\/[^/]+\/)?update$/;

/**
 * `GET /github/repos` can take up to 120 s on the hub's side (`REPOS_TIMEOUT_MS`), and `POST /github/login` waits up to 15 s
 * for the code. Clone is an async job and needs no long limit. 125 s is above 120 s and below Bun's maximum of 255 s.
 */
export const GITHUB_IDLE_TIMEOUT_SECONDS = 125;

const GITHUB_PATH_RE = /^\/(?:cli\/)?api\/(?:hosts\/[^/]+\/)?github\/(?:repos|login)$/;

/**
 * A settings change on an instance waits for the node (20 s) and, if it fails, for the undo (up to 20 s more), and the hub waits up to
 * 180 s for a node (`UPDATE_TIMEOUT_MS`). So `PATCH` and `POST .../restart` of one instance get the update limit.
 */
const INSTANCE_CHANGE_RE = /^\/(?:cli\/)?api\/(?:hosts\/[^/]+\/)?instances\/[0-9a-f]{12}(?:\/restart)?$/;

/**
 * The approve of a maintenance grant runs the provisioner script on the target before it answers: a connect of up to
 * 10 s, runs of up to 15 s each, a restore after a failure and the commit of up to 10 s. A failed run can take about
 * 55 s. The answer of a retire holds the only notice that names the lines to remove, so it must not be cut. 90 s is
 * above that and below Bun's maximum of 255 s. A session grant answers at once, so the longer limit does it no harm.
 */
export const SSH_APPROVE_IDLE_TIMEOUT_SECONDS = 90;

const SSH_APPROVE_RE = /^\/(?:cli\/)?api\/ssh\/grants\/[^/]+\/approve$/;

/**
 * Starting a background session takes up to about 120 s on the node, and the hub waits up to 150 s for it
 * (`BACKGROUND_TIMEOUT_MS` in hosts/api/constants.ts). So `POST .../sessions/<id>/background` gets 155 s, above that wait and below Bun's
 * maximum of 255 s. It applies to the browser-to-hub request and to the hub-to-node request.
 * Stopping a session (`.../sessions/<id>/stop`) takes up to about 15 s on the node, and the hub waits 60 s for it
 * (`STOP_TIMEOUT_MS`). It reuses the same limit, which is above that wait.
 */
export const BACKGROUND_IDLE_TIMEOUT_SECONDS = 155;

const BACKGROUND_PATH_RE =
  /^\/(?:cli\/)?api\/(?:hosts\/[^/]+\/)?instances\/[0-9a-f]{12}\/sessions\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(?:background|stop)$/;

/**
 * An event stream sends nothing between events (only a keepalive every 15 s), so it must not hit the idle limit.
 * `/api/events` and `/cli/api/events` carry the update stream. `/api/sessions/events` carries the browser session list.
 * `/api/process-trees/events` carries one process tree. The CLI has no sessions stream and no process tree stream.
 */
const EVENTS_PATH_RE = /^\/(?:(?:cli\/)?api\/events|api\/(?:sessions|process-trees)\/events)$/;

type Fetch = (req: Request, server: Server<undefined>) => Response | Promise<Response>;

/** The idle limits that a caller can set. */
interface IdleLimits {
  seconds: number;
  githubSeconds: number;
}

/** A kind of request that needs its own idle limit, and the limit. */
interface IdleRule {
  matches: (method: string, pathname: string) => boolean;
  seconds: (limits: IdleLimits) => number;
}

/** The first rule that matches a request decides its limit. A request that matches none keeps the server limit. */
const IDLE_RULES: readonly IdleRule[] = [
  { matches: (method, pathname) => method === "GET" && EVENTS_PATH_RE.test(pathname), seconds: () => 0 },
  {
    matches: (method, pathname) => method === "POST" && UPDATE_PATH_RE.test(pathname),
    seconds: (limits) => limits.seconds,
  },
  {
    matches: (method, pathname) =>
      INSTANCE_CHANGE_RE.test(pathname) && (pathname.endsWith("/restart") ? method === "POST" : method === "PATCH"),
    seconds: (limits) => limits.seconds,
  },
  {
    matches: (method, pathname) => method === "POST" && BACKGROUND_PATH_RE.test(pathname),
    seconds: () => BACKGROUND_IDLE_TIMEOUT_SECONDS,
  },
  {
    matches: (method, pathname) =>
      GITHUB_PATH_RE.test(pathname) &&
      ((method === "GET" && pathname.endsWith("/repos")) || (method === "POST" && pathname.endsWith("/login"))),
    seconds: (limits) => limits.githubSeconds,
  },
  {
    matches: (method, pathname) => method === "POST" && SSH_APPROVE_RE.test(pathname),
    seconds: () => SSH_APPROVE_IDLE_TIMEOUT_SECONDS,
  },
];

/** Wraps an app's fetch so that an update route (`POST`) may stay idle for `seconds`, and the GitHub repo list and login start for `githubSeconds`. */
export function withLongUpdates(
  app: { fetch(req: Request, env?: unknown): Response | Promise<Response> },
  seconds: number = UPDATE_IDLE_TIMEOUT_SECONDS,
  githubSeconds: number = GITHUB_IDLE_TIMEOUT_SECONDS,
): Fetch {
  const limits = { seconds, githubSeconds };

  return (req, server) => {
    const { pathname } = new URL(req.url);
    const rule = IDLE_RULES.find((candidate) => candidate.matches(req.method, pathname));
    if (rule) server.timeout(req, rule.seconds(limits));
    return app.fetch(req, server);
  };
}

/** Test settings for the mains: a shorter server-wide idle limit and update limit. */
export interface ServeLimits {
  idleTimeout?: number;
  updateIdleTimeout?: number;
}
