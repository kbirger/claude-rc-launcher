/*
 * The HTTP routes for the sessions of one instance. They are a thin layer over the session classes in
 * SessionCatalog.ts (which read transcripts), PinnedRoot.ts (which checks the real root and opens files through
 * files.ts) and SessionBackground.ts (which starts and stops a background session). This file never holds a checked
 * root as a string. See docs/session-files.md for the whole picture.
 *
 * The routes, mounted at /instances/:id/sessions:
 *   GET /                 the sessions of the instance folder, newest first (InstanceSessions.list, plus live status).
 *   GET /:sid/touched     the files the session wrote or edited (Session.touched), without refused places.
 *   GET /:sid/files       one folder of the session folder (PinnedRoot.list). ?path=sub/folder, ?hidden=1 shows
 *                         dot names.
 *   GET /:sid/file        a preview of one file (PinnedRoot.preview). ?path=rel/file or ?abs=/full/path.
 *   GET /:sid/download    the bytes of one file (PinnedRoot.download). ?path= or ?abs=, as for /file.
 *   POST /:sid/background resumes the session in the background with Remote Control (PinnedRoot.background).
 *                         Body { restart?: boolean }. 200 { short }, or the refusal status with { error }.
 *   POST /:sid/stop       stops the live session (PinnedRoot.stop). No body. 200 { stopped: true }, or the refusal
 *                         status with { error }.
 *
 * Every /:sid route first finds the session again from its transcript (sessionOf, with InstanceSessions.find). Then
 * Session.open runs the real-root check in PinnedRoot.pin. It takes the first cwd of the transcript as the lexical
 * root, and then takes the real path of that folder (realpath). The instance user writes the transcript, so the cwd
 * is only a hint. These checks must hold, or the answer is 404:
 *   - the root is not a file system root (such as "/"),
 *   - the instance folder is still its own real path (no part of it became a link),
 *   - the real root is inside the real instance folder,
 *   - for a work tree session, the real root is inside <instance>/.claude/worktrees.
 *
 * A `path` request stays inside that real root: files.ts checks each path. An `abs` request names a file by its
 * full path, so it can reach a file outside the session folder. The `abs` gate (PinnedRoot.touchedFile) serves it
 * only when:
 *   - the path is touched AND confirmed: the transcript has a Write, Edit, MultiEdit or NotebookEdit call for it,
 *     and a result for that call without an error (so the write really happened),
 *   - the match is exact: the resolved request path equals the list entry (no case on Windows), and the file is then
 *     opened from the list entry, never from the request text,
 *   - the path is not in a refused place (absRefused in paths.ts): /proc, /sys, /dev, the node's own state folders,
 *     and on Windows any path that is not a drive-letter path. The /touched route leaves the same places out.
 *
 * Where each check lives: the instance id and session id patterns are here. The query rules of `path` and `abs` are in
 * filetarget.ts. The real-root check, the `abs` gate and the EXACT and EXACT_FILE open modes are in PinnedRoot.ts. The
 * refused places are in shared/paths.ts (absRefused). The touched list and its confirmation rules are in touched.ts
 * (touchedIn). The checks while a file is opened (inside the root, links, hard links, no blocking open) are in files.ts.
 */
import { Hono } from "hono";
import type { Context } from "hono";
import type { Instances } from "../../instances";
import { downloadHeaders } from "../../shared/disposition";
import { HttpError } from "../../shared/HttpError";
import { PathRules } from "../../shared/PathRules";
import { bunRunner } from "../../shared/runner";
import type { Runner } from "../../shared/runner";
import type { startBackground as startBackgroundDefault } from "../background/start";
import type { stopSession as stopSessionDefault } from "../background/stop";
import type { BackgroundPlatform } from "../background/types";
import type { openDownload as openDownloadDefault, previewIn as previewInDefault } from "../files";
import { parseFileTarget } from "../filetarget";
import { gitIdentity } from "../gitchanges";
import type { LiveInfo } from "../live";
import type { PinnedRoot } from "../PinnedRoot";
import { parseRestart } from "../requests";
import type { Session } from "../Session";
import { SessionBackground } from "../SessionBackground";
import type { ClaudeHome } from "../SessionBackground";
import { SessionCatalog } from "../SessionCatalog";
import type { SessionCatalogOptions } from "../SessionCatalog";
import { SESSION_ID } from "../transcript";
import type { TranscriptFs } from "../transcriptfs";

/** An instance id: exactly 12 lowercase hex characters, for example "0123456789ab". */
const ID_RE = /^[0-9a-f]{12}$/;

export interface SessionApiDeps {
  instances: Instances;
  fs?: TranscriptFs;
  /** Replace the file opener and the preview reader (tests). */
  openDownload?: typeof openDownloadDefault;
  previewIn?: typeof previewInDefault;
  /** The node's own state folders: an `abs` there is never served. */
  refuseDirs?: readonly string[];
  /** Path rules for `abs` (tests). Defaults to the platform of the node. */
  platform?: NodeJS.Platform;
  /** Reads the running sessions under a home folder (tests). Defaults to readLiveSessions. */
  live?: (home: string) => Promise<ReadonlyMap<string, LiveInfo>>;
  /** Runs git for the changed list (tests). Defaults to a real process. */
  run?: Runner;
  /** One catalog for the whole app, so that every router shares one name cache. Without it, the options above build one. */
  sessions?: SessionCatalog;
  /** The platform pieces of background sessions. Without it, the background routes answer 501. */
  backgroundPlatform?: BackgroundPlatform;
  /** Replace the background start sequence (tests). Defaults to startBackground. */
  background?: typeof startBackgroundDefault;
  /** Replace the background stop sequence (tests). Defaults to stopSession. */
  stop?: typeof stopSessionDefault;
  /** Where the one log line of a background start goes (tests replace it). Defaults to console.log. */
  log?: (line: string) => void;
}

/** The catalog options that `deps` sets. An option that `deps` does not set is left out, so the catalog default applies. */
function catalogOptions(deps: SessionApiDeps): SessionCatalogOptions {
  return {
    ...(deps.fs ? { fs: deps.fs } : {}),
    ...(deps.live ? { live: deps.live } : {}),
    ...(deps.refuseDirs ? { refuseDirs: deps.refuseDirs } : {}),
    ...(deps.platform ? { platform: deps.platform } : {}),
    ...(deps.openDownload ? { openDownload: deps.openDownload } : {}),
    ...(deps.previewIn ? { previewIn: deps.previewIn } : {}),
  };
}

/**
 * The lookups that every route of an instance's sessions starts with: the instance folder (400 for a bad id, 501 for a
 * host without sessions), the session found again from its transcript (400 for a bad id, 404 when there is none) and the
 * checked real root of that session.
 */
export function sessionLookup(instances: Instances, catalog: SessionCatalog) {
  async function home(context: Context): Promise<ClaudeHome> {
    const id = context.req.param("id") ?? "";
    if (!ID_RE.test(id)) throw new HttpError(400, "invalid instance id");
    if (!instances.claudeHome) throw new HttpError(501, "sessions are not available on this host");
    return instances.claudeHome(id);
  }

  /** The session the request names, found again from its transcript on every request. */
  async function sessionOf(context: Context): Promise<Session> {
    const target = await home(context);
    const sessionId = context.req.param("sid") ?? "";
    if (!SESSION_ID.test(sessionId)) throw new HttpError(400, "invalid session id");
    const session = await catalog.instance(target).find(sessionId);
    if (!session) throw new HttpError(404, "session not found");
    return session;
  }

  /** The checked real root of the session the request names. */
  async function pinnedOf(context: Context): Promise<PinnedRoot> {
    return (await sessionOf(context)).open();
  }

  return { home, sessionOf, pinnedOf };
}

type Lookup = ReturnType<typeof sessionLookup>;

/** The list of the sessions, and the files that a session touched or that git shows as changed. */
function listingRoutes(hono: Hono, lookup: Lookup, catalog: SessionCatalog, run: Runner): void {
  const { home, pinnedOf } = lookup;

  // Live status is extra: when the running-session files cannot be read, the list is still answered (InstanceSessions.list).
  hono.get("/", async (context) => context.json(await catalog.instance(await home(context)).list()));

  hono.get("/:sid/touched", async (context) => {
    const pinnedRoot = await pinnedOf(context);
    // Refused paths are left out, so that the list never shows a link that the abs gate answers with 404.
    return context.json(await pinnedRoot.session.touched({ dirs: await catalog.refusedDirs() }));
  });

  // What git shows as changed in the folder since the session started (also by commands that the touched list cannot see).
  hono.get("/:sid/changed", async (context) => {
    const target = await home(context);
    const pinnedRoot = await pinnedOf(context);
    // A session that /clear joined to earlier ones started with the first of them.
    const since = await catalog.instance(target).chainStartedAt(pinnedRoot.session.id);
    return context.json(await pinnedRoot.changed({ run, identity: gitIdentity(target) }, since));
  });
}

/** The start and the stop of a background session. */
function backgroundRoutes(hono: Hono, lookup: Lookup, background: SessionBackground): void {
  const { home, pinnedOf } = lookup;

  // Resumes the session in the background with Remote Control.
  // One log line for every outcome, also a refusal before the start and a throw. A bad session id is logged as "-".
  hono.post("/:sid/background", async (context) => {
    const result = await background.logged("background", context.req.param("sid"), async () => {
      const restart = parseRestart(await context.req.text());
      const target = await home(context);
      const pinned = await pinnedOf(context);
      return background.start({ target, pinned, instanceId: context.req.param("id") ?? "", restart });
    });
    return result.ok ? context.json({ short: result.short }) : context.json({ error: result.error }, result.status);
  });

  // Stops the live session. No body. One log line for every outcome, as for the start.
  hono.post("/:sid/stop", async (context) => {
    const result = await background.logged("stop", context.req.param("sid"), async () => {
      const target = await home(context);
      return background.stop({ target, pinned: await pinnedOf(context) });
    });
    return result.ok ? context.json({ stopped: true }) : context.json({ error: result.error }, result.status);
  });
}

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

/** One folder of the session folder, the preview of a file and the download of a file. */
function fileRoutes(hono: Hono, lookup: Lookup, pathApi: PathRules): void {
  const { pinnedOf } = lookup;
  const targetOf = (context: Context) =>
    parseFileTarget({ path: context.req.query("path"), abs: context.req.query("abs") }, pathApi);

  hono.get("/:sid/files", async (context) => {
    if (context.req.query("abs") !== undefined) throw new HttpError(400, "abs is not accepted here");
    return context.json(
      await (await pinnedOf(context)).list(context.req.query("path") ?? "", context.req.query("hidden") === "1"),
    );
  });

  hono.get("/:sid/file", async (context) => {
    const target = targetOf(context);
    const pinnedRoot = await pinnedOf(context);
    const preview =
      "path" in target
        ? await pinnedRoot.preview(target.path)
        : await (await pinnedRoot.touchedFile(target.abs)).preview();
    context.header("X-Content-Type-Options", "nosniff");
    return context.json(preview);
  });

  hono.get("/:sid/download", async (context) => {
    const target = targetOf(context);
    const pinnedRoot = await pinnedOf(context);
    const download =
      "path" in target
        ? await pinnedRoot.download(target.path)
        : await (await pinnedRoot.touchedFile(target.abs)).download();
    return downloadResponse(download, context.req.raw.signal);
  });
}

/** Routes for the sessions of one instance. Mount at `/instances/:id/sessions`. */
export function sessionApi(deps: SessionApiDeps): Hono {
  const catalog = deps.sessions ?? new SessionCatalog(catalogOptions(deps));
  const run = deps.run ?? bunRunner;
  const lookup = sessionLookup(deps.instances, catalog);
  const background = new SessionBackground({
    instances: deps.instances,
    platform: deps.backgroundPlatform,
    run,
    background: deps.background,
    stop: deps.stop,
    log: deps.log,
  });
  const hono = new Hono();
  listingRoutes(hono, lookup, catalog, run);
  backgroundRoutes(hono, lookup, background);
  fileRoutes(hono, lookup, PathRules.for(catalog.platform));
  return hono;
}
