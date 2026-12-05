import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HostPlatform } from "../shared/HostPlatform";
import { markShadowed } from "./permrules";
import { SettingsFile } from "./SettingsFile";
import type { LayerScope, PermissionLayers } from "./SettingsFile";

type GitRoot = { root: string } | { reason: string };

/**
 * The git root of a session folder: the nearest folder above (or at) `root` that has a `.git` directory. The walk stops at
 * the home folder (a repository rooted there is not used) and at the file system root. A `.git` file is a work tree.
 */
async function findGitRoot(root: string, home: string, ownerUid?: number): Promise<GitRoot> {
  let dir = root;

  for (;;) {
    if (dir === home) return { reason: "no git repository below the home folder" };
    const self = await lstatOrUndefined(dir);
    if (!self) return { reason: "the session folder cannot be read" };
    const verdict = await verdictOf(dir, self, ownerUid);
    if (verdict) return verdict;
    const parent = dirname(dir);
    if (parent === dir) return { reason: "no git repository found" };
    dir = parent;
  }
}

async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch {
    return undefined;
  }
}

/** True when the instance user is known and does not own all of these. */
function isForeign(entries: Stats[], ownerUid: number | undefined): boolean {
  return ownerUid !== undefined && entries.some((entry) => entry.uid !== ownerUid);
}

/** What one folder on the way up says: the git root, a reason to stop, or undefined to go on to its parent. */
async function verdictOf(dir: string, self: Stats, ownerUid: number | undefined): Promise<GitRoot | undefined> {
  if (self.isSymbolicLink()) return { reason: "a folder on the way to the git root is a symlink" };
  const git = await lstatOrUndefined(join(dir, ".git"));
  if (!git) return undefined;
  if (git.isFile()) return { reason: "this is a git work tree" };
  if (git.isSymbolicLink()) return { reason: "the .git entry is a symlink" };
  if (!git.isDirectory()) return undefined;
  return isForeign([git, self], ownerUid) ? { reason: "the git root is owned by another user" } : { root: dir };
}

function hostOf(options: { host?: HostPlatform; platform?: NodeJS.Platform }): HostPlatform {
  return options.host ?? (options.platform ? HostPlatform.of(options.platform) : HostPlatform.current());
}

/** The managed file, on a host that has one. `managedPath` replaces its path (tests). */
function managedFiles(host: HostPlatform, managedPath: string | undefined): SettingsFile[] {
  if (host.managedSettingsPath === undefined) return [];
  return [new SettingsFile("managed", managedPath ?? host.managedSettingsPath, {})];
}

export class ClaudeSettings {
  private constructor(
    /** Highest precedence first. */
    readonly files: readonly SettingsFile[],
  ) {}

  /** The user file of one home folder. */
  static forHome(options: { home: string; ownerUid?: number; isRoot?: () => boolean }): ClaudeSettings {
    return new ClaudeSettings([
      new SettingsFile("user", join(options.home, ".claude", "settings.json"), {
        ownerUid: options.ownerUid,
        ...(options.isRoot ? { isRoot: options.isRoot } : {}),
      }),
    ]);
  }

  /** The file of one scope, if this set has one. */
  file(scope: LayerScope): SettingsFile | undefined {
    return this.files.find((settingsFile) => settingsFile.scope === scope);
  }

  /**
   * All the files that apply to a session. `root` is the checked real root of the session folder (Session.open).
   * `managedPath` replaces the Linux managed file path (tests).
   */
  static async forSession(options: {
    home: string;
    root: string;
    ownerUid?: number;
    isRoot?: () => boolean;
    platform?: NodeJS.Platform;
    host?: HostPlatform;
    managedPath?: string;
  }): Promise<ClaudeSettings> {
    const { home, root, ownerUid } = options;
    const host = hostOf(options);
    const found = await findGitRoot(root, home, ownerUid);
    const files = managedFiles(host, options.managedPath);
    const own = { ownerUid, ...(options.isRoot ? { isRoot: options.isRoot } : {}) };
    files.push(
      "root" in found
        ? new SettingsFile("local", join(found.root, ".claude", "settings.local.json"), own)
        : new SettingsFile("local", null, { unknownReason: found.reason }),
    );
    // The file in the session folder is also read when it is not the same file as the local file.
    if (!("root" in found) || found.root !== root)
      files.push(new SettingsFile("legacy-local", join(root, ".claude", "settings.local.json"), own));
    files.push(new SettingsFile("project", join(root, ".claude", "settings.json"), own));
    files.push(new SettingsFile("user", join(home, ".claude", "settings.json"), own));
    return new ClaudeSettings(files);
  }

  /** Reads every file, then marks the allow rules that a deny or ask rule overrides. */
  async layers(): Promise<PermissionLayers> {
    const layers = await Promise.all(this.files.map((settingsFile) => settingsFile.read()));
    const marked = markShadowed(layers.map((layer) => ({ scope: layer.scope, rules: layer.rules })));
    for (const layer of layers) layer.rules = marked.filter((markedRule) => markedRule.scope === layer.scope);
    return { layers };
  }
}
