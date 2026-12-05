import type { Context } from "hono";
import type { User } from "../../auth";
import { HOST_ID_RE } from "../../shared/hostid";
import { HttpError } from "../../shared/HttpError";
import { INSTANCES_READ_HEADER } from "../../shared/instancesread";
import { HostError } from "../client";
import type { HostClient } from "../client";
import type { HostRegistry } from "../HostRegistry";
import { isForwardableStatus } from "../replystatus";

const ID_RE = /^[0-9a-f]{12}$/;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_PATH_QUERY = 4096;

interface NodeReply {
  status: number;
  body: unknown;
  headers?: Headers;
}
export type NodeCall = (context: Context, client: HostClient) => Promise<NodeReply>;
type Handler = (context: Context) => Promise<Response>;

/** The route helpers that every group of forwarding routes shares: who the node is, and how a node answer becomes an answer of the hub. */
export interface ForwardKit {
  /** The time that a call to a node may take, unless a route needs longer. */
  requestTimeoutMs: number;
  /** The signed-in user of a request. */
  userOf: (context: Context) => User | undefined;
  /** The node that the `:host` of the path names. A host that is unknown, or `local`, is a 404. */
  clientOf: (context: Context) => { id: string; client: HostClient };
  /** Runs a call to a node and gives its answer to the browser. A HostError becomes the 502 of the hub. */
  forward: (call: NodeCall) => Handler;
  /** Like `forward`, for routes that answer JSON only: 200 and 400 to 599 pass, any other node status is a 502. */
  forwardJson: (call: NodeCall) => Handler;
  instanceId: (context: Context) => string;
  sessionId: (context: Context) => string;
  /** `/api/instances/<id>/sessions` of the node. */
  sessionsBase: (context: Context) => string;
  /** A `path` query: at most 4096 characters, no NUL. Undefined when absent. */
  pathQuery: (context: Context) => string | undefined;
  /** The file a file or download request names: exactly one of `path` and `abs`, each checked like `path`. */
  fileQuery: (context: Context) => { path: string } | { abs: string };
}

const userOf = (context: Context) => context.get("user" as never) as User | undefined;

function instanceId(context: Context): string {
  const id = context.req.param("id") ?? "";
  if (!ID_RE.test(id)) throw new HttpError(400, "invalid instance id");
  return id;
}

function sessionId(context: Context): string {
  const sid = context.req.param("sid") ?? "";
  if (!SESSION_ID_RE.test(sid)) throw new HttpError(400, "invalid session id");
  return sid;
}

/** A path that is at most 4096 characters long and has no NUL. */
function checkedPath(path: string): string {
  if (path.length > MAX_PATH_QUERY || path.includes("\0")) throw new HttpError(400, "invalid path");
  return path;
}

function pathQuery(context: Context): string | undefined {
  const path = context.req.query("path");
  return path === undefined ? undefined : checkedPath(path);
}

function requiredPathQuery(context: Context): string {
  const path = context.req.query("path");
  if (path === undefined) throw new HttpError(400, "path is required");
  return checkedPath(path);
}

function fileQuery(context: Context): { path: string } | { abs: string } {
  const abs = context.req.query("abs");
  if (abs === undefined) return { path: requiredPathQuery(context) };
  if (context.req.query("path") !== undefined) throw new HttpError(400, "give path or abs, not both");
  // Only the node knows its own path rules (it may be Windows), so absoluteness is checked there.
  return { abs: checkedPath(abs) };
}

/** The answer of the hub for the answer of a node. */
function answerOf(context: Context, reply: NodeReply): Response {
  // The one header of a node that the web needs.
  const readAt = reply.headers?.get(INSTANCES_READ_HEADER);
  if (readAt) context.header(INSTANCES_READ_HEADER, readAt);
  return reply.status === 204 ? context.body(null, 204) : context.json(reply.body, reply.status as 200);
}

export function createForwardKit(options: { registry: HostRegistry; requestTimeoutMs: number }): ForwardKit {
  const clientOf = (context: Context): { id: string; client: HostClient } => {
    const id = context.req.param("host") ?? "";
    const hostEntry = HOST_ID_RE.test(id) && id !== "local" ? options.registry.get(id) : undefined;
    if (!hostEntry) throw new HttpError(404, "unknown host");
    return { id, client: hostEntry.client };
  };

  const forward = (call: NodeCall): Handler => {
    return async (context) => {
      const { id, client } = clientOf(context);

      try {
        return answerOf(context, await call(context, client));
      } catch (error) {
        if (error instanceof HostError) return context.json({ error: error.message, host: id }, 502);
        throw error;
      }
    };
  };

  const forwardJson = (call: NodeCall): Handler =>
    forward(async (context, hostClient) => {
      const harness = await call(context, hostClient);
      if (isForwardableStatus(harness.status)) return harness;
      return { status: 502, body: { error: "bad response", host: clientOf(context).id } };
    });

  return {
    requestTimeoutMs: options.requestTimeoutMs,
    userOf,
    clientOf,
    forward,
    forwardJson,
    instanceId,
    sessionId,
    sessionsBase: (context) => `/api/instances/${instanceId(context)}/sessions`,
    pathQuery,
    fileQuery,
  };
}
