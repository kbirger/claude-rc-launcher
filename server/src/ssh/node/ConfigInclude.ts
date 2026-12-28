import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import type { AccountFiles } from "./accountfiles";
import { CHECK_AGENT, hasInclude, NOT_A_TARGET, probeProblem } from "./clientconfig";
import type { ConfigCheck, ConfigProbe } from "./clientconfig";
import { removeQuietly } from "./files";
import { entryAt } from "./ownedentry";

/** Two states of a file that nobody changed in between. */
function sameState(before: Stats | undefined, after: Stats | undefined): boolean {
  if (!before || !after) return before === after;
  return before.ino === after.ino && before.size === after.size && before.ctimeMs === after.ctimeMs;
}

/**
 * The `Include` line at the top of `~/.ssh/config`. That file belongs to the owner: the node adds this one line, keeps
 * every other byte, and leaves the file alone when it is a link, has another owner or fails the check.
 */
export class ConfigInclude {
  private readonly path: string;
  private readonly line: string;
  private readonly included: string[];

  constructor(
    private readonly options: {
      sshFolder: string;
      /** The absolute path of the file to include. */
      file: string;
      /** The folder for the new text until the check is done. It is on the same file system. */
      stage: string;
      check: ConfigCheck;
      files: AccountFiles;
    },
  ) {
    this.path = join(options.sshFolder, "config");
    const file = options.files.configPath(options.file);
    this.line = `Include ${file}`;
    this.included = [file];
    // An owner can write the line by hand in the short form.
    if (options.sshFolder === join(userInfo().homedir, ".ssh")) this.included.push(`~/.ssh/${basename(options.file)}`);
  }

  /** Adds the line when it is missing. `probe` is a target that must work through the new file. */
  async ensure(probe: ConfigProbe): Promise<void> {
    if (await this.isThere()) return;

    try {
      await this.add(probe);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${reason}. Add this line at the top of ${this.path} by hand: ${this.line}`, { cause: error });
    }
  }

  /** Reads through a link too: an owner with a dotfiles folder adds the line there. */
  private async isThere(): Promise<boolean> {
    const text = await readFile(this.path, "utf8").catch(() => "");
    return hasInclude(text, this.included);
  }

  /** The state of the file, or undefined when there is none. A file that the node must leave alone is an error. */
  private async changeable(): Promise<Stats | undefined> {
    const { files } = this.options;
    const stats = await files.own(this.path, "file");
    if (!stats) return undefined;
    if (files.strangersCanWrite(stats)) throw new Error(`others can write to ${this.path}`);
    // A rename would part the two names of the file.
    if (stats.nlink > 1) throw new Error(`${this.path} has a second name (a hard link)`);
    return stats;
  }

  private async add(probe: ConfigProbe): Promise<void> {
    const { files } = this.options;
    const before = await this.changeable();
    const old = before ? await readFile(this.path) : Buffer.alloc(0);
    const staged = join(this.options.stage, `.new-${randomUUID()}`);

    try {
      await files.create(staged, Buffer.concat([Buffer.from(`${this.line}\n`), old]), before);
      await this.checkStaged(staged, probe);
      if (!sameState(before, await entryAt(this.path))) throw new Error(`${this.path} changed during the check`);
      await files.replace(staged, this.path);
    } finally {
      await removeQuietly(staged);
    }
  }

  /** This check also covers owner and mode of the included file: `ssh -F` checks them only for an included file. */
  private async checkStaged(staged: string, probe: ConfigProbe): Promise<void> {
    for (const question of [{ destination: NOT_A_TARGET }, probe]) {
      const result = await this.options.check(staged, question.destination, CHECK_AGENT);
      const problem = probeProblem(result, question, CHECK_AGENT);
      // The text keeps the path that the owner knows, and not the random name of the staged file.
      if (problem) throw new Error(problem.replaceAll(staged, this.path));
    }
  }
}
