import type { Context, Hono } from "hono";
import { HttpError } from "../../shared/HttpError";
import { isObject, readJson } from "../../shared/requests";
import { runAudited } from "../auditedcall";
import type { DownloadRelay } from "../DownloadRelay";
import type { HostAuditLog } from "../HostAuditLog";
import { BACKGROUND_TIMEOUT_MS, STOP_TIMEOUT_MS } from "./constants";
import type { ForwardKit } from "./forwardkit";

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

/** What a session shows: its touched files, the calls that were blocked, the changes, and the files themselves. */
function sessionReadRoutes(remote: Hono, kit: ForwardKit): void {
  const { forwardJson, sessionId, sessionsBase, pathQuery, fileQuery, requestTimeoutMs } = kit;
  const sessionPath = (context: Context) => `${sessionsBase(context)}/${sessionId(context)}`;
  const timeout = { timeoutMs: requestTimeoutMs };

  remote.get(
    "/instances/:id/sessions",
    forwardJson((context, hostClient) => hostClient.call("GET", sessionsBase(context), timeout)),
  );
  remote.get(
    "/instances/:id/sessions/:sid/touched",
    forwardJson((context, hostClient) => hostClient.call("GET", `${sessionPath(context)}/touched`, timeout)),
  );
  remote.get(
    "/instances/:id/sessions/:sid/blocked",
    forwardJson((context, hostClient) => hostClient.call("GET", `${sessionPath(context)}/blocked`, timeout)),
  );
  remote.get(
    "/instances/:id/sessions/:sid/changed",
    forwardJson((context, hostClient) => hostClient.call("GET", `${sessionPath(context)}/changed`, timeout)),
  );
  remote.get(
    "/instances/:id/sessions/:sid/files",
    forwardJson((context, hostClient) => {
      const base = `${sessionPath(context)}/files`;
      if (context.req.query("abs") !== undefined) throw new HttpError(400, "abs is not accepted here");
      const path = pathQuery(context);
      const query = {
        ...(path !== undefined ? { path: path } : {}),
        ...(context.req.query("hidden") === "1" ? { hidden: "1" } : {}),
      };
      return hostClient.call("GET", base, { ...(Object.keys(query).length ? { query } : {}), ...timeout });
    }),
  );
  remote.get(
    "/instances/:id/sessions/:sid/file",
    forwardJson((context, hostClient) => {
      const base = `${sessionPath(context)}/file`;
      return hostClient.call("GET", base, { query: fileQuery(context), ...timeout });
    }),
  );
}

/** What a session does: it goes to the background, it stops, and its files are downloaded. */
function sessionActionRoutes(remote: Hono, kit: ForwardKit, audit: HostAuditLog, relay: DownloadRelay): void {
  const { forwardJson, instanceId, sessionId, sessionsBase, fileQuery, requestTimeoutMs } = kit;

  // Background Remote Control. The node call takes up to about 120 s, so the hub waits longer than for other routes.
  remote.post(
    "/instances/:id/sessions/:sid/background",
    forwardJson(async (context, hostClient) => {
      const restart = await parseBackgroundBody(context);
      const target = {
        user: kit.userOf(context),
        host: kit.clientOf(context).id,
        instance: instanceId(context),
        session: sessionId(context),
      };
      const call = () =>
        hostClient.call("POST", `${sessionsBase(context)}/${target.session}/background`, {
          json: restart === undefined ? {} : { restart },
          timeoutMs: BACKGROUND_TIMEOUT_MS,
        });
      return runAudited(call, audit.background(target, restart));
    }),
  );
  // Stops the live session. No body.
  remote.post(
    "/instances/:id/sessions/:sid/stop",
    forwardJson(async (context, hostClient) => {
      const target = {
        user: kit.userOf(context),
        host: kit.clientOf(context).id,
        instance: instanceId(context),
        session: sessionId(context),
      };
      const call = () =>
        hostClient.call("POST", `${sessionsBase(context)}/${target.session}/stop`, { timeoutMs: STOP_TIMEOUT_MS });
      return runAudited(call, audit.stop(target));
    }),
  );
  remote.get("/instances/:id/sessions/:sid/download", async (context) => {
    const { id, client } = kit.clientOf(context);
    const path = `${sessionsBase(context)}/${sessionId(context)}/download`;
    const query = fileQuery(context);
    const answer = await relay.relay(client, id, {
      path,
      query,
      signal: context.req.raw.signal,
      headerTimeoutMs: requestTimeoutMs,
    });
    if (answer.kind === "bytes") return new Response(answer.body, { status: 200, headers: answer.headers });
    return context.json(answer.body, answer.status as 400);
  });
}

/** The routes of the sessions of an instance. */
export function sessionRoutes(remote: Hono, kit: ForwardKit, audit: HostAuditLog, relay: DownloadRelay): void {
  sessionReadRoutes(remote, kit);
  sessionActionRoutes(remote, kit, audit, relay);
}
