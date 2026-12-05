/*
 * The HTTP routes for the sessions of one instance. They are a thin layer over the session classes in
 * SessionCatalog.ts (which read transcripts), PinnedRoot.ts (which checks the real root and opens files through
 * files.ts) and SessionBackground.ts (which starts and stops a background session). No route code holds a checked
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
 * Where each check lives: the instance id and session id patterns are in
 * handlers/lookup.ts. The query rules of `path` and `abs` are in
 * filetarget.ts. The real-root check, the `abs` gate and the EXACT and EXACT_FILE open modes are in PinnedRoot.ts. The
 * refused places are in shared/paths.ts (absRefused). The touched list and its confirmation rules are in touched.ts
 * (touchedIn). The checks while a file is opened (inside the root, links, hard links, no blocking open) are in files.ts.
 */
import { Hono } from "hono";
import {
  changedFiles,
  downloadFile,
  listFiles,
  listSessions,
  previewFile,
  startBackgroundSession,
  stopLiveSession,
  touchedFiles,
} from "./handlers/session";
import type { SessionVariables } from "./handlers/session";

export interface SessionApiDeps {
  instances: SessionVariables["sessionBackend"];
  /** One catalog for the whole app, so that every router shares one name cache. */
  catalog: SessionVariables["sessionCatalog"];
  background: SessionVariables["sessionBackgrounds"];
  run: SessionVariables["sessionRun"];
}

/** Routes for the sessions of one instance. Mount at `/instances/:id/sessions`. */
export function sessionApi(deps: SessionApiDeps): Hono<{ Variables: SessionVariables }> {
  const hono = new Hono<{ Variables: SessionVariables }>();

  hono.use("*", async (context, next) => {
    context.set("sessionBackend", deps.instances);
    context.set("sessionCatalog", deps.catalog);
    context.set("sessionBackgrounds", deps.background);
    context.set("sessionRun", deps.run);
    await next();
  });
  hono.get("/", listSessions);
  hono.get("/:sid/touched", touchedFiles);
  hono.get("/:sid/changed", changedFiles);
  hono.post("/:sid/background", startBackgroundSession);
  hono.post("/:sid/stop", stopLiveSession);
  hono.get("/:sid/files", listFiles);
  hono.get("/:sid/file", previewFile);
  hono.get("/:sid/download", downloadFile);

  return hono;
}
