/*
 * The Claude Code settings files that hold permission rules. See docs/superpowers/specs/2026-11-14-permissions-design.md.
 *
 * SettingsFile is one file. ClaudeSettings is the set of files that apply to one home folder or to one session.
 * A user controls the files and the folders around them, so every read goes through
 * readUserFile (no hard link, no FIFO, size cap). It follows a symlink to the real file and requires the real file to be
 * owned by the instance user, so a link cannot name another user's file.
 *
 * Where Claude Code keeps the files (https://code.claude.com/docs/en/settings):
 *   user          <home>/.claude/settings.json
 *   project       <session folder>/.claude/settings.json (shared, committed)
 *   local         <git root>/.claude/settings.local.json (since Claude Code 2.1.211)
 *   legacy-local  <session folder>/.claude/settings.local.json (older versions wrote it there, newer ones still read it)
 *   managed       /etc/claude-code/managed-settings.json on Linux (read-only)
 * The layers are listed with the highest precedence first: managed, local, legacy-local, project, user.
 */
import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { isObject } from "../shared/requests";
import { FileConflict, FileRefused, readUserFile, writeUserFile } from "../shared/safefile";
import type { FileRead } from "../shared/safefile";
import { ClaudeFolderMaker } from "./ClaudeFolderMaker";
import type { FolderOptions } from "./ClaudeFolderMaker";
import { SettingsError } from "./errors";
import { parseRule, rulesOf, withRule, withoutRule } from "./permrules";
import type { MarkedRule, RuleList } from "./permrules";

export { SettingsError } from "./errors";

export type LayerScope = "user" | "project" | "local" | "legacy-local" | "managed";

export interface Layer {
  scope: LayerScope;
  /** Null when the node cannot tell where Claude Code puts the file. */
  path: string | null;
  /** True for user, project and local when the path is known. False for managed and legacy-local. */
  writable: boolean;
  state: "ok" | "missing" | "invalid" | "unknown-path";
  /** For `invalid` and `unknown-path`. */
  reason?: string;
  /** SHA-256 of the file as read (state `ok`). A writer uses it to find out that the file changed. */
  hash?: string;
  /** The file that was really read, when it is not at `path` (a symlink in the name or in a folder). */
  resolvedPath?: string;
  rules: MarkedRule[];
  warnings: string[];
}

export interface PermissionLayers {
  layers: Layer[];
}

const WRITABLE_SCOPES: readonly LayerScope[] = ["user", "project", "local"];
const MAX_RULE_CHARS = 2000;
const RULE_LISTS: readonly string[] = ["allow", "ask", "deny"];

export function checkRule(list: string, raw: unknown): asserts raw is string {
  if (!RULE_LISTS.includes(list)) throw new SettingsError(400, "the list must be allow, ask or deny");
  if (typeof raw !== "string" || raw.length === 0) throw new SettingsError(400, "the rule is empty");
  if (raw.length > MAX_RULE_CHARS) throw new SettingsError(400, `the rule is longer than ${MAX_RULE_CHARS} characters`);

  if (/[\p{Cc}\u2028\u2029]/u.test(raw)) throw new SettingsError(400, "the rule has a control character");
  if (!parseRule(raw)) throw new SettingsError(400, "the rule is malformed: use Tool or Tool(specifier)");
}

/** The text of a settings file as a JSON object, or the reason why it is not one. */
function parseObject(text: string): { doc: Record<string, unknown> } | { reason: string } {
  let doc: unknown;

  try {
    doc = JSON.parse(text);
  } catch {
    return { reason: "it is not valid JSON" };
  }

  return isObject(doc) ? { doc } : { reason: "it is not a JSON object" };
}

/** Runs the change on the text. A failure that is not already a SettingsError becomes a 422. */
function applyChange(
  change: (text: string | null) => { text: string; changed: boolean },
  text: string | null,
): { text: string; changed: boolean } {
  try {
    return change(text);
  } catch (error) {
    if (error instanceof SettingsError) throw error;
    throw new SettingsError(422, `the file cannot be edited: ${(error as Error).message}`);
  }
}

/** A file that was read for an edit: what the read said and the text of a file that exists. */
interface ReadForEdit {
  fileRead: Exclude<FileRead, { kind: "invalid" }>;
  text: string | null;
}

/** The real path of the file, only when it is not the path that was asked for. */
function resolvedPathPart(path: string, realPath: string | undefined): Pick<Layer, "resolvedPath"> {
  return realPath !== undefined && realPath !== path ? { resolvedPath: realPath } : {};
}

export class SettingsFile {
  constructor(
    readonly scope: LayerScope,
    readonly path: string | null,
    private readonly opts: FolderOptions & { unknownReason?: string } = {},
  ) {}

  private get writable(): boolean {
    return this.path !== null && WRITABLE_SCOPES.includes(this.scope);
  }

  private layer(state: Layer["state"], extra: Partial<Layer> = {}): Layer {
    return { scope: this.scope, path: this.path, writable: this.writable, state, rules: [], warnings: [], ...extra };
  }

  /** Never throws. A bad file gives state `invalid` with a reason. */
  async read(): Promise<Layer> {
    const path = this.path;
    if (path === null)
      return this.layer("unknown-path", { reason: this.opts.unknownReason ?? "the path is not known" });
    // Symlinks are followed (a settings file kept in a dotfiles repo is common). The real file must belong to the instance user.
    const fileRead = await readUserFile(path, { follow: true, ...this.ownerOption() });
    if (fileRead.kind === "missing") return this.layer("missing");
    if (fileRead.kind === "invalid") return this.layer("invalid", { reason: fileRead.reason });
    const parsed = parseObject(fileRead.bytes.toString("utf8"));
    if ("reason" in parsed) return this.layer("invalid", { reason: parsed.reason });
    const { rules, warnings } = rulesOf(parsed.doc);
    return this.layer("ok", {
      hash: fileRead.hash,
      ...resolvedPathPart(path, fileRead.realPath),
      warnings,
      rules: rules.map((rule) => ({ ...rule, scope: this.scope })),
    });
  }

  async addRule(options: { list: RuleList; raw: string; expectedHash: string | null }): Promise<Layer> {
    checkRule(options.list, options.raw);
    return this.edit(options.expectedHash, (text) => withRule(text, options.list, options.raw));
  }

  async removeRule(options: { list: RuleList; raw: string; expectedHash: string }): Promise<Layer> {
    checkRule(options.list, options.raw);
    return this.edit(options.expectedHash, (text) => {
      if (text === null) throw new SettingsError(404, "the file does not exist");
      const rule = withoutRule(text, options.list, options.raw);
      if (!rule.changed) throw new SettingsError(404, "the rule is not in the file");
      return rule;
    });
  }

  private ownerOption(): { ownerUid?: number } {
    return this.opts.ownerUid === undefined ? {} : { ownerUid: this.opts.ownerUid };
  }

  /**
   * Reads the file, applies `change` to its text and writes the result to the real file behind the path (a symlink stays).
   * `expectedHash` is what the caller saw. It is checked here for a clear error and again inside the write, which is
   * the check that cannot race. Returns the layer read back after the write.
   */
  private async edit(
    expectedHash: string | null,
    change: (text: string | null) => { text: string; changed: boolean },
  ): Promise<Layer> {
    const path = this.editablePath();
    const { fileRead, text } = await this.readForEdit(path, expectedHash);
    const next = applyChange(change, text);
    if (!next.changed) return this.read();
    const target = fileRead.kind === "ok" && fileRead.realPath !== undefined ? fileRead.realPath : path;
    // A new file may need its `.claude` folder (one level only, never a path). As root the folder goes to the instance user.
    if (fileRead.kind === "missing") await new ClaudeFolderMaker(this.opts).make(dirname(target));
    await this.write(target, next.text, expectedHash);
    return this.read();
  }

  /** The path of the file, only when the node knows it and the scope may be written. */
  private editablePath(): string {
    if (this.path === null) throw new SettingsError(403, this.opts.unknownReason ?? "the path is not known");
    if (!this.writable) throw new SettingsError(403, `the ${this.scope} settings file is read-only`);
    return this.path;
  }

  /**
   * Reads the file for an edit. A file that cannot be read, or is not a JSON object, is 422. A file that is not what the
   * caller saw (another hash, or a file where the caller saw none) is 409.
   */
  private async readForEdit(path: string, expectedHash: string | null): Promise<ReadForEdit> {
    const fileRead = await readUserFile(path, { follow: true, ...this.ownerOption() });
    if (fileRead.kind === "invalid") throw new SettingsError(422, `the file cannot be edited: ${fileRead.reason}`);
    let text: string | null = null;

    if (fileRead.kind === "ok") {
      text = fileRead.bytes.toString("utf8");
      const parsed = parseObject(text);
      if ("reason" in parsed) throw new SettingsError(422, `the file cannot be edited: ${parsed.reason}`);
    }

    if ((fileRead.kind === "ok" ? fileRead.hash : null) !== expectedHash)
      throw new SettingsError(409, "the file changed since it was read");
    return { fileRead, text };
  }

  /** Writes the new text to the real file. A new file gets the group of its folder (the write checks that the folder is the user's). */
  private async write(target: string, text: string, expectedHash: string | null): Promise<void> {
    let gid: number | undefined;

    try {
      gid = (await lstat(dirname(target))).gid;
    } catch {
      gid = undefined;
    }

    try {
      await writeUserFile(target, Buffer.from(text, "utf8"), {
        ...this.ownerOption(),
        ...(gid !== undefined ? { gid } : {}),
        expectedHash,
        follow: true,
        ...(this.opts.isRoot ? { isRoot: this.opts.isRoot } : {}),
      });
    } catch (error) {
      if (error instanceof FileConflict) throw new SettingsError(409, "the file changed since it was read");
      if (error instanceof FileRefused) throw new SettingsError(403, error.reason);
      throw error;
    }
  }
}
