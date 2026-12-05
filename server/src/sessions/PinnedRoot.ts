/*
 * The checked real root of one session. A PinnedRoot exists only after the real-root check passed, and it is the only
 * code that calls the file opener for a session. See docs/session-files.md.
 *
 * EXACT means { exactRoot: true }: files.ts must find that the root it gets is already a real path, so a folder
 * that became a link after PinnedRoot.pin checked it is refused. EXACT_FILE adds exactPath: no link anywhere below
 * the root, and a file with a second hard link is refused, because a link would name a file that is not on the
 * touched list.
 */
import { realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { HttpError } from "../shared/HttpError";
import { PathRules } from "../shared/PathRules";
import { absRefused, PathError, within } from "../shared/paths";
import { startBackground } from "./background/start";
import type { BackgroundDeps, BackgroundResult } from "./background/start";
import { stopSession } from "./background/stop";
import type { StopSessionDeps, StopSessionResult } from "./background/stop";
import { ClaudeSettings } from "./ClaudeSettings";
import { listIn } from "./files";
import type { Download, Listing, Preview } from "./files";
import { changedIn } from "./gitchanges";
import type { ChangedFile, GitDeps } from "./gitchanges";
import type { Session } from "./Session";
import type { SessionCatalog } from "./SessionCatalog";
import type { PermissionLayers } from "./SettingsFile";

/** The root handed over is the real path that PinnedRoot.pin checked. A change after the check is refused. */
const EXACT = { exactRoot: true } as const;
/** For a touched file served by `abs`: its parent folder is the root, and neither the folder nor the name may be a link. */
const EXACT_FILE = { exactRoot: true, exactPath: true } as const;

/** Real path of `p`. A missing or unreadable folder (ENOENT, ENOTDIR, EACCES, ELOOP) is 404. */
async function realOrMissing(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    throw new HttpError(404, "session folder not found");
  }
}

/** A session folder that is gone is a 404, not a server error. */
async function inRoot<Value>(root: string, fn: () => Promise<Value>): Promise<Value> {
  try {
    if (!(await stat(root)).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new PathError(404, "session folder not found");
  }

  return fn();
}

/** The real path of the instance folder, which must be the stored path itself. */
async function unmovedFolder(instance: string): Promise<string> {
  // The instance path was stored as a real path, so a different real path means the folder or a parent became a link.
  const real = await realOrMissing(instance);
  if (!(within(real, instance) && within(instance, real))) throw new HttpError(404, "session folder not found");
  return real;
}

export class PinnedRoot {
  /** No I/O here. Only `pin` builds one, after the check. */
  private constructor(
    readonly session: Session,
    private readonly real: string,
  ) {}

  /**
   * The session folder, found again from the transcript on every request. The instance user writes the transcript,
   * so its cwd is only a hint: `real` is where the folder really is, and it must sit inside the real instance folder
   * (and inside the real work trees folder for a work tree session). `root` is the lexical cwd, for the transcript.
   * File functions get `real`.
   */
  static async pin(session: Session): Promise<PinnedRoot> {
    const { root, worktree } = session;
    if (dirname(root) === root) throw new HttpError(404, "session not found");
    const real = await realOrMissing(root);
    const instance = resolve(session.instance.path);
    const realInstance = await unmovedFolder(instance);
    if (!within(real, realInstance)) throw new HttpError(404, "session folder not found");
    if (worktree && !within(real, await realOrMissing(join(instance, ".claude", "worktrees"))))
      throw new HttpError(404, "session folder not found");
    if (dirname(real) === real) throw new HttpError(404, "session not found");
    return new PinnedRoot(session, real);
  }

  /**
   * The settings layers that apply to this session (see SettingsFile.ts). Settings files can sit outside the session
   * folder (the home folder, the git root above it), so they are not read through the file opener of this class.
   * Only the checked real root comes from here.
   */
  async permissions(options: { ownerUid?: number; isRoot?: () => boolean }): Promise<PermissionLayers> {
    return (await this.settings(options)).layers();
  }

  /** The settings files that apply to this session (see SettingsFile.ts). A route edits a rule through one of them. */
  settings(options: { ownerUid?: number; isRoot?: () => boolean }): Promise<ClaudeSettings> {
    const catalog = this.session.instance.catalog;
    return ClaudeSettings.forSession({
      home: this.session.instance.home,
      root: this.real,
      platform: catalog.platform,
      ...(options.ownerUid !== undefined ? { ownerUid: options.ownerUid } : {}),
      ...(options.isRoot ? { isRoot: options.isRoot } : {}),
    });
  }

  /** One folder of the session folder. */
  list(rel: string, hidden: boolean): Promise<Listing> {
    const real = this.real;
    return inRoot(real, () => listIn(real, rel, hidden, EXACT));
  }

  /** The files that git shows as changed in the session folder since `since`. See gitchanges.ts. */
  changed(gitDeps: GitDeps, since: string): Promise<ChangedFile[]> {
    return changedIn({ ...gitDeps, real: this.real, label: this.session.root, since });
  }

  /** Resumes the session in the background, in its real root. See background/start.ts. */
  background(
    options: Omit<BackgroundDeps, "cwd" | "sessionId" | "trust"> & { trust: (real: string) => Promise<void> },
    start: typeof startBackground = startBackground,
  ): Promise<BackgroundResult> {
    const real = this.real;
    return start({ ...options, cwd: real, sessionId: this.session.id, trust: () => options.trust(real) });
  }

  /** Stops the live session, with its real root as the working folder. See background/stop.ts. */
  stop(
    options: Omit<StopSessionDeps, "cwd" | "sessionId">,
    stop: typeof stopSession = stopSession,
  ): Promise<StopSessionResult> {
    return stop({ ...options, cwd: this.real, sessionId: this.session.id });
  }

  /** A preview of a file inside the session folder. */
  preview(rel: string): Promise<Preview> {
    const real = this.real;
    const catalog = this.session.instance.catalog;
    return inRoot(real, () => catalog.previewIn(real, rel, EXACT));
  }

  /** The bytes of a file inside the session folder. The opener result is returned as it is. */
  download(rel: string): Promise<Download> {
    const real = this.real;
    const catalog = this.session.instance.catalog;
    return inRoot(real, () => catalog.openDownload(real, rel, EXACT));
  }

  /**
   * The touched file that an `abs` request names. It is served only when it equals a path on the session's touched
   * list. Then its real parent folder is the root. Nothing reads the file system for an `abs` before it matched, and a
   * miss never tells whether the file exists.
   */
  async touchedFile(abs: string): Promise<PinnedFile> {
    const session = this.session;
    const catalog = session.instance.catalog;
    const platform = catalog.platform;
    const path = PathRules.for(platform);
    const want = path.resolve(abs);
    const key = (item: string) => path.fold(item);
    const dirs = await catalog.refusedDirs();
    // Never served, even when written: UNC and device paths on Windows, /proc, /sys, /dev, the node's state folders.
    if (absRefused(abs, { platform, dirs }) || absRefused(want, { platform, dirs }))
      throw new HttpError(404, "file was not touched by this session");
    // The same lexical root, transcript and refused folders as /touched, so the list matches what the browser was shown.
    const touched = await session.touched({ dirs });
    // Only a confirmed write counts: a denied or failed call to a path wrote nothing there.
    const hit = touched
      .filter((touchedFile) => touchedFile.confirmed)
      .find((touchedFile) => key(touchedFile.path) === key(want));
    if (!hit || absRefused(hit.path, { platform, dirs }))
      throw new HttpError(404, "file was not touched by this session");
    // The list entry, never the request text.
    const file = path.resolve(hit.path);
    return new PinnedFile(catalog, path.dirname(file), path.basename(file));
  }
}

/** A touched file outside the session folder that passed the `abs` gate. Only `PinnedRoot.touchedFile` builds one. */
class PinnedFile {
  /** No I/O here. */
  constructor(
    private readonly catalog: SessionCatalog,
    private readonly dir: string,
    private readonly name: string,
  ) {}

  /** A preview of the file. */
  preview(): Promise<Preview> {
    return this.catalog.previewIn(this.dir, this.name, EXACT_FILE);
  }

  /** The bytes of the file. The opener result is returned as it is. */
  download(): Promise<Download> {
    return this.catalog.openDownload(this.dir, this.name, EXACT_FILE);
  }
}

export type { PinnedFile };
