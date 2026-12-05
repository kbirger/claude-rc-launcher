import type { Context } from "hono";
import { HttpError } from "../../../shared/HttpError";
import { isObject, readJson } from "../../../shared/requests";
import { runAudited } from "../../auditedcall";
import { BACKGROUND_TIMEOUT_MS, STOP_TIMEOUT_MS } from "../constants";
import { forwardedJson } from "./remote";
import type { RemoteContext, RemoteRoute } from "./remote";

/** The `restart` of a background request: true, false or absent. Every bad body gets the text of the node. */
async function parseBackgroundBody(context: Context): Promise<boolean | undefined> {
  const badBody = new HttpError(400, "restart must be true or false");
  const body = await readJson(context).catch(() => {
    throw badBody;
  });
  if (!isObject(body)) throw badBody;
  const restart = body.restart;
  if (restart !== undefined && typeof restart !== "boolean") throw badBody;

  return restart;
}

const timeout = (context: RemoteContext) => ({ timeoutMs: context.var.forwardKit.requestTimeoutMs });

const sessionPath = (context: RemoteContext) => {
  const { sessionsBase, sessionId } = context.var.forwardKit;

  return `${sessionsBase(context)}/${sessionId(context)}`;
};

export const remoteSessions = forwardedJson((context, hostClient) =>
  hostClient.call("GET", context.var.forwardKit.sessionsBase(context), timeout(context)),
);

/** A read of one thing that a session shows, which the node answers on the same path. */
export function remoteSessionRead(what: "touched" | "blocked" | "changed"): RemoteRoute {
  return forwardedJson((context, hostClient) =>
    hostClient.call("GET", `${sessionPath(context)}/${what}`, timeout(context)),
  );
}

export const remoteFiles = forwardedJson((context, hostClient) => {
  const base = `${sessionPath(context)}/files`;
  if (context.req.query("abs") !== undefined) throw new HttpError(400, "abs is not accepted here");
  const path = context.var.forwardKit.pathQuery(context);
  const query = {
    ...(path !== undefined ? { path: path } : {}),
    ...(context.req.query("hidden") === "1" ? { hidden: "1" } : {}),
  };

  return hostClient.call("GET", base, { ...(Object.keys(query).length ? { query } : {}), ...timeout(context) });
});

export const remoteFile = forwardedJson((context, hostClient) => {
  const base = `${sessionPath(context)}/file`;

  return hostClient.call("GET", base, { query: context.var.forwardKit.fileQuery(context), ...timeout(context) });
});

const auditTarget = (context: RemoteContext) => {
  const { userOf, clientOf, instanceId, sessionId } = context.var.forwardKit;

  return {
    user: userOf(context),
    host: clientOf(context).id,
    instance: instanceId(context),
    session: sessionId(context),
  };
};

// Background Remote Control. The node call takes up to about 120 s, so the hub waits longer than for other routes.
export const remoteBackground = forwardedJson(async (context, hostClient) => {
  const restart = await parseBackgroundBody(context);
  const target = auditTarget(context);
  const call = () =>
    hostClient.call("POST", `${context.var.forwardKit.sessionsBase(context)}/${target.session}/background`, {
      json: restart === undefined ? {} : { restart },
      timeoutMs: BACKGROUND_TIMEOUT_MS,
    });

  return runAudited(call, context.var.remoteAudit.background(target, restart));
});

// Stops the live session. No body.
export const remoteStop = forwardedJson(async (context, hostClient) => {
  const target = auditTarget(context);
  const call = () =>
    hostClient.call("POST", `${context.var.forwardKit.sessionsBase(context)}/${target.session}/stop`, {
      timeoutMs: STOP_TIMEOUT_MS,
    });

  return runAudited(call, context.var.remoteAudit.stop(target));
});

export const remoteDownload: RemoteRoute = async (context) => {
  const { forwardKit: kit, downloadRelay } = context.var;
  const { id, client } = kit.clientOf(context);
  const path = `${kit.sessionsBase(context)}/${kit.sessionId(context)}/download`;
  const query = kit.fileQuery(context);
  const answer = await downloadRelay.relay(client, id, {
    path,
    query,
    signal: context.req.raw.signal,
    headerTimeoutMs: kit.requestTimeoutMs,
  });
  if (answer.kind === "bytes") return new Response(answer.body, { status: 200, headers: answer.headers });

  return context.json(answer.body, answer.status as 400);
};
