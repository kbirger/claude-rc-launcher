import type { Context, Handler } from "hono";
import type { Instances } from "../../../instances";
import { downloadHeaders } from "../../../shared/disposition";
import { HttpError } from "../../../shared/HttpError";
import { PathRules } from "../../../shared/PathRules";
import type { Runner } from "../../../shared/runner";
import { parseFileTarget } from "../../filetarget";
import { gitIdentity } from "../../gitchanges";
import type { PinnedRoot } from "../../PinnedRoot";
import { parseRestart } from "../../requests";
import type { SessionBackground } from "../../SessionBackground";
import type { SessionCatalog } from "../../SessionCatalog";
import { sessionLookup } from "./lookup";

/** What the router puts on the context for these handlers. */
export interface SessionVariables {
  sessionBackend: Instances;
  sessionCatalog: Pick<SessionCatalog, "instance" | "refusedDirs" | "platform">;
  sessionBackgrounds: Pick<SessionBackground, "logged" | "start" | "stop">;
  /** Runs git for the changed list. */
  sessionRun: Runner;
}

type Route = Handler<{ Variables: SessionVariables }>;

type SessionContext = Context<{ Variables: SessionVariables }>;

const lookupOf = (context: SessionContext) => sessionLookup(context.var.sessionBackend, context.var.sessionCatalog);

// Live status is extra: when the running-session files cannot be read, the list is still answered (InstanceSessions.list).
export const listSessions: Route = async (context) => {
  const target = await lookupOf(context).home(context);

  return context.json(await context.var.sessionCatalog.instance(target).list());
};

export const touchedFiles: Route = async (context) => {
  const pinnedRoot = await lookupOf(context).pinnedOf(context);

  // Refused paths are left out, so that the list never shows a link that the abs gate answers with 404.
  return context.json(await pinnedRoot.session.touched({ dirs: await context.var.sessionCatalog.refusedDirs() }));
};

/** What git shows as changed in the folder since the session started (also by commands that the touched list cannot see). */
export const changedFiles: Route = async (context) => {
  const lookup = lookupOf(context);
  const target = await lookup.home(context);
  const pinnedRoot = await lookup.pinnedOf(context);
  // A session that /clear joined to earlier ones started with the first of them.
  const since = await context.var.sessionCatalog.instance(target).chainStartedAt(pinnedRoot.session.id);

  return context.json(await pinnedRoot.changed({ run: context.var.sessionRun, identity: gitIdentity(target) }, since));
};

// Resumes the session in the background with Remote Control.
// One log line for every outcome, also a refusal before the start and a throw. A bad session id is logged as "-".
export const startBackgroundSession: Route = async (context) => {
  const background = context.var.sessionBackgrounds;
  const result = await background.logged("background", context.req.param("sid") ?? "", async () => {
    const restart = parseRestart(await context.req.text());
    const lookup = lookupOf(context);
    const target = await lookup.home(context);
    const pinned = await lookup.pinnedOf(context);

    return background.start({ target, pinned, instanceId: context.req.param("id") ?? "", restart });
  });

  return result.ok ? context.json({ short: result.short }) : context.json({ error: result.error }, result.status);
};

// Stops the live session. No body. One log line for every outcome, as for the start.
export const stopLiveSession: Route = async (context) => {
  const background = context.var.sessionBackgrounds;
  const result = await background.logged("stop", context.req.param("sid") ?? "", async () => {
    const lookup = lookupOf(context);
    const target = await lookup.home(context);

    return background.stop({ target, pinned: await lookup.pinnedOf(context) });
  });

  return result.ok ? context.json({ stopped: true }) : context.json({ error: result.error }, result.status);
};

/** The response of a download. The file closes when the request is aborted, and when building the response fails. */
function downloadResponse(download: Awaited<ReturnType<PinnedRoot["download"]>>, signal: AbortSignal): Response {
  try {
    const headers = downloadHeaders(download.name, download.size);

    const onAbort = () => {
      download.close();
      download.stream.cancel().catch(() => {});
    };

    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });

    return new Response(download.stream, { headers });
  } catch (error) {
    download.close();
    throw error;
  }
}

const targetOf = (context: SessionContext) =>
  parseFileTarget(
    { path: context.req.query("path"), abs: context.req.query("abs") },
    PathRules.for(context.var.sessionCatalog.platform),
  );

export const listFiles: Route = async (context) => {
  if (context.req.query("abs") !== undefined) throw new HttpError(400, "abs is not accepted here");
  const pinnedRoot = await lookupOf(context).pinnedOf(context);

  return context.json(await pinnedRoot.list(context.req.query("path") ?? "", context.req.query("hidden") === "1"));
};

export const previewFile: Route = async (context) => {
  const target = targetOf(context);
  const pinnedRoot = await lookupOf(context).pinnedOf(context);
  const preview =
    "path" in target
      ? await pinnedRoot.preview(target.path)
      : await (await pinnedRoot.touchedFile(target.abs)).preview();
  context.header("X-Content-Type-Options", "nosniff");

  return context.json(preview);
};

export const downloadFile: Route = async (context) => {
  const target = targetOf(context);
  const pinnedRoot = await lookupOf(context).pinnedOf(context);
  const download =
    "path" in target
      ? await pinnedRoot.download(target.path)
      : await (await pinnedRoot.touchedFile(target.abs)).download();

  return downloadResponse(download, context.req.raw.signal);
};
