/*
 * The HTTP routes for the sessions of one instance. They are a thin layer over the session classes in
 * SessionCatalog.ts (which read transcripts) and PinnedRoot.ts (which checks the real root and opens files through
 * files.ts). This file never holds a checked root as a string. See docs/session-files.md for the whole picture.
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
 * Where each check lives: the instance id and session id patterns and targetOf are here. The real-root check, the
 * `abs` gate and the EXACT and EXACT_FILE open modes are in PinnedRoot.ts. The refused places are in shared/paths.ts
 * (absRefused). The touched list and its confirmation rules are in touched.ts (touchedIn). The checks while a file is
 * opened (inside the root, links, hard links, no blocking open) are in files.ts.
 */
import { Hono } from "hono";
import type { Context } from "hono";
import { posix, win32 as win32Path } from "node:path";
import type { Instances } from "../../instances";
import { downloadHeaders } from "../../shared/disposition";
import { HttpError } from "../../shared/HttpError";
import { PathError } from "../../shared/paths";
import { bunRunner } from "../../shared/runner";
import type { Runner } from "../../shared/runner";
import { powershellProcess, winStopPid } from "../../win/background";
import { linuxStopper, userRunner } from "../background/linux";
import type { BackgroundResult, startBackground as startBackgroundDefault } from "../background/start";
import type { stopSession as stopSessionDefault } from "../background/stop";
import type { ClaudeRun } from "../background/types";
import type { openDownload as openDownloadDefault, previewIn as previewInDefault } from "../files";
import { findSessionProcess } from "../live";
import type { LiveInfo, LiveProcess } from "../live";
import type { PinnedRoot } from "../PinnedRoot";
import type { Session } from "../Session";
import { SessionCatalog } from "../SessionCatalog";
import type { SessionCatalogOptions } from "../SessionCatalog";
import type { TranscriptFs } from "../transcriptfs";

/** An instance id: exactly 12 lowercase hex characters, for example "0123456789ab". */
const ID_RE = /^[0-9a-f]{12}$/;
/**
 * A session id: a lowercase UUID in 8-4-4-4-12 hex groups, for example "11111111-2222-3333-4444-555555555555".
 * It is also the transcript file name (`<id>.jsonl`), so it can never hold a "/" or "..".
 */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_ABS = 4096;
/** Any control character (code 0 to 31, or 127). For example "/tmp/a\nb" has a line feed and is refused with 400. */

// A control character: the C0 controls and DEL (the C1 range is left out of \p{Cc}).
const CONTROL = /[^\P{Cc}\u0080-\u009f]/u;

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

/** Which file a file or download request names: `path` (relative to the session folder) or `abs` (a touched file). */
type Target = { path: string } | { abs: string };

/**
 * The lookups that every route of an instance's sessions starts with: the instance folder (400 for a bad id, 501 for a
 * host without sessions) and the session found again from its transcript (400 for a bad id, 404 when there is none).
 */
export function sessionLookup(instances: Instances, catalog: SessionCatalog) {
  async function home(context: Context): Promise<Awaited<ReturnType<NonNullable<Instances["claudeHome"]>>>> {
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

  return { home, sessionOf };
}

/** Routes for the sessions of one instance. Mount at `/instances/:id/sessions`. */
export function sessionApi(deps: SessionApiDeps): Hono {
  const { instances } = deps;
  const catalog = deps.sessions ?? new SessionCatalog(catalogOptions(deps));
  const platform = catalog.platform;
  const run = deps.run ?? bunRunner;
  const win = platform === "win32";
  const pathApi = win ? win32Path : posix;
  const hono = new Hono();

  const { home, sessionOf } = sessionLookup(instances, catalog);

  /** The checked real root of the session the request names. */
  async function pinnedOf(context: Context): Promise<PinnedRoot> {
    return (await sessionOf(context)).open();
  }

  /** Exactly one of `path` and `abs`. An `abs` must be absolute, at most 4096 characters, with no control character. */
  function targetOf(context: Context): Target {
    const path = context.req.query("path");
    const abs = context.req.query("abs");
    if (path !== undefined && abs !== undefined) throw new HttpError(400, "give path or abs, not both");

    if (abs === undefined) {
      if (path === undefined) throw new HttpError(400, "path is required");
      return { path };
    }

    if (abs.length > MAX_ABS || CONTROL.test(abs)) throw new HttpError(400, "invalid path");
    if (!pathApi.isAbsolute(abs)) throw new HttpError(400, "abs must be an absolute path");
    return { abs };
  }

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
    const identity = target.identity ?? { home: target.home, path: process.env.PATH ?? "/usr/bin:/bin" };
    // A session that /clear joined to earlier ones started with the first of them.
    const inst = catalog.instance(target);
    const starts = await Promise.all(
      (await catalog.chains.chainOf(pinnedRoot.session.id)).map(async (id) => (await inst.find(id))?.startedAt),
    );
    const since =
      starts.filter((start): start is string => typeof start === "string").sort()[0] ?? new Date(0).toISOString();
    return context.json(await pinnedRoot.changed({ run, identity }, since));
  });

  /**
   * The pieces that the start and the stop of a background session share. They depend on the platform of the node:
   * the Claude Code runner, the live process lookup, the checked signal stop and the lock key. 501 when this host
   * has no Claude Code program or no way to run it. `ensureDaemon` is set on Linux only.
   */
  function backgroundPieces(target: Awaited<ReturnType<typeof home>>, sessionId: string) {
    const unavailable = new HttpError(501, "Background sessions are not available on this host.");
    const { claudeBin } = target;
    if (!claudeBin) throw unavailable;
    const findProcess = () => findSessionProcess({ home: target.home, sessionId });
    const stillLive = async () => (await findProcess()) !== undefined;
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const lockKey = `${target.home}\u0000${sessionId}`;

    if (platform === "linux" && target.identity && instances.ensureDaemon) {
      const user = target.user;
      const ensure = instances.ensureDaemon.bind(instances);

      return {
        findProcess,
        lockKey,
        run: userRunner(target.identity, claudeBin),
        // The signal goes as the instance user, and only to Claude Code of that user.
        stopPid: linuxStopper({ identity: target.identity, claudeBin, run, stillLive, sleep }),
        ensureDaemon: () => ensure(user),
        ownDaemonFails: true,
      };
    }

    if (platform === "win32" && instances.backgroundRunner) {
      let claudeRun: ClaudeRun;

      try {
        claudeRun = instances.backgroundRunner();
      } catch {
        throw unavailable;
      }

      return {
        findProcess,
        lockKey,
        run: claudeRun,
        // Only claude.exe of the service account, with the start time of the live file, is killed.
        stopPid: (proc: LiveProcess) =>
          winStopPid(proc, {
            query: powershellProcess(run),
            owner: instances.backgroundOwner?.(),
            kill: (pid) => process.kill(pid),
            stillLive,
            sleep,
          }),
        ownDaemonFails: false,
      };
    }

    throw unavailable;
  }

  // Resumes the session in the background with Remote Control.
  // One log line for every outcome, also a refusal before the start and a throw. A bad session id is logged as "-".
  hono.post("/:sid/background", async (context) => {
    const sid = context.req.param("sid");

    const log = (status: number) => {
      (deps.log ?? console.log)(`background session=${SESSION_ID.test(sid) ? sid : "-"} status=${status}`);
    };

    try {
      const result = await startInBackground(context);
      log(result.ok ? 200 : result.status);
      return result.ok ? context.json({ short: result.short }) : context.json({ error: result.error }, result.status);
    } catch (error) {
      log(error instanceof HttpError || error instanceof PathError ? error.status : 500);
      throw error;
    }
  });

  async function startInBackground(context: Context): Promise<BackgroundResult> {
    const text = (await context.req.text()).trim();
    let body: unknown = {};

    try {
      if (text !== "") body = JSON.parse(text);
    } catch {
      body = undefined;
    }

    const object = typeof body === "object" && body !== null && !Array.isArray(body);
    const restart = object ? (body as { restart?: unknown }).restart : undefined;
    if (!object || (restart !== undefined && typeof restart !== "boolean"))
      throw new HttpError(400, "restart must be true or false");

    const target = await home(context);
    const pinnedRoot = await pinnedOf(context);
    const trustInstanceFolder = instances.trustInstanceFolder?.bind(instances);
    if (!target.claudeBin || !trustInstanceFolder)
      throw new HttpError(501, "Background sessions are not available on this host.");
    const id = context.req.param("id") ?? "";

    return pinnedRoot.background(
      {
        ...backgroundPieces(target, pinnedRoot.session.id),
        restart: restart === true,
        trust: (real: string) => trustInstanceFolder(id, real),
      },
      deps.background,
    );
  }

  // Stops the live session. No body. One log line for every outcome, as for the start.
  hono.post("/:sid/stop", async (context) => {
    const sid = context.req.param("sid");

    const log = (status: number) => {
      (deps.log ?? console.log)(`stop session=${SESSION_ID.test(sid) ? sid : "-"} status=${status}`);
    };

    try {
      const target = await home(context);
      const pinnedRoot = await pinnedOf(context);
      const { run: claudeRun, findProcess, stopPid, lockKey } = backgroundPieces(target, pinnedRoot.session.id);
      const result = await pinnedRoot.stop({ run: claudeRun, findProcess, stopPid, lockKey }, deps.stop);
      log(result.ok ? 200 : result.status);
      return result.ok ? context.json({ stopped: true }) : context.json({ error: result.error }, result.status);
    } catch (error) {
      log(error instanceof HttpError || error instanceof PathError ? error.status : 500);
      throw error;
    }
  });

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

    try {
      const headers = downloadHeaders(download.name, download.size);

      const onAbort = () => {
        download.close();
        download.stream.cancel().catch(() => {});
      };

      const signal = context.req.raw.signal;
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      return new Response(download.stream, { headers });
    } catch (error) {
      download.close();
      throw error;
    }
  });

  return hono;
}
