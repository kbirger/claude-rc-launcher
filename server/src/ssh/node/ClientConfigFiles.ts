import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, rmdir } from "node:fs/promises";
import { join } from "node:path";
import type { AccountFiles } from "./accountfiles";
import {
  CHECK_AGENT,
  clientConfig,
  firstLineStart,
  isSafeFolder,
  keyFileName,
  keyLineEnd,
  KNOWN_HOSTS_NAME,
  knownHosts,
  NOT_A_TARGET,
  probeProblem,
  publicKeys,
} from "./clientconfig";
import type { ConfigCheck, ConfigProbe } from "./clientconfig";
import { ConfigInclude } from "./ConfigInclude";
import { removeEntry, removeQuietly } from "./files";
import { entryAt } from "./ownedentry";
import type { TargetSummary } from "./SshBroker";

/** The start of the name of a file that is not in use yet. A crash can leave one behind. */
const STAGED = ".new-";
const CONFIG_NAME = "config.claude-rc";
const FOLDER_NAME = "claude-rc";

export interface ClientConfigOptions {
  /**
   * The `.ssh` folder of the account that this process runs as. `ssh` finds it by the passwd entry and not by HOME, so
   * a service with another HOME writes files that `ssh` does not read.
   */
  sshFolder: string;
  /** The state folder of the node. It goes into the first line, so that two nodes do not replace each other's file. */
  owner: string;
  /** The `exec` text of the platform. It holds only in a session, and has no quotes. */
  sessionTest: string;
  check: ConfigCheck;
  /** The file work of the platform. */
  files: AccountFiles;
  log: (line: string) => void;
}

/** The text of a file, or undefined when it is missing, a link or not readable. */
async function readOwn(path: string): Promise<string | undefined> {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

    try {
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * The ssh config of the targets, for the account of the node: `~/.ssh/config.claude-rc`, the public files in
 * `~/.ssh/claude-rc`, and one `Include` line in `~/.ssh/config`. A bad file would stop every `ssh` of the account. So the
 * real `ssh` checks a new file for each target before the file gets its name, and the old file stays when a check fails.
 */
export class ClientConfigFiles {
  private readonly folder: string;
  private readonly file: string;
  private readonly include: ConfigInclude;
  /** The newest list that no run took yet. */
  private next: readonly TargetSummary[] | undefined;
  private running: Promise<void> | undefined;
  /** The log lines of the last run. The hub sends the targets often, so the same line is not repeated. */
  private said: string[] = [];
  /**
   * False until this process wrote the config, where a file does not show who can write to it. `ssh` refuses a file that
   * others can write, so the first run makes the file again also when its text is right.
   */
  private trusted: boolean;

  constructor(private readonly options: ClientConfigOptions) {
    this.trusted = options.files.showsAccess;
    this.folder = join(options.sshFolder, FOLDER_NAME);
    this.file = join(options.sshFolder, CONFIG_NAME);
    this.include = new ConfigInclude({
      sshFolder: options.sshFolder,
      file: this.file,
      stage: this.folder,
      check: options.check,
      files: options.files,
    });
  }

  /**
   * Makes the files fit the targets. One run at a time: a list that waits is replaced by a newer one. It never rejects:
   * a failure is one line in the log.
   */
  apply(targets: readonly TargetSummary[]): Promise<void> {
    this.next = targets;
    this.running ??= this.drain();
    return this.running;
  }

  /** Deletes the files of this node. The `Include` line stays: without the file it does nothing. */
  remove(): Promise<void> {
    return this.apply([]);
  }

  private async drain(): Promise<void> {
    while (this.next) {
      const targets = this.next;
      this.next = undefined;
      this.report(await this.run(targets));
    }

    this.running = undefined;
  }

  private report(lines: string[]): void {
    for (const line of lines) if (!this.said.includes(line)) this.options.log(`ssh config: ${line}`);
    this.said = lines;
  }

  /** One run. Gives the lines for the log. */
  private async run(targets: readonly TargetSummary[]): Promise<string[]> {
    const { owner, sessionTest, files } = this.options;
    const folder = files.configPath(this.folder);
    const { text, skipped, probes } = clientConfig({ targets, folder, owner, sessionTest });

    try {
      if (probes.length > 0) await this.write(targets, { text, probes });
      else await this.removeFiles();
      return skipped;
    } catch (error) {
      return [...skipped, error instanceof Error ? error.message : String(error)];
    }
  }

  private async write(
    targets: readonly TargetSummary[],
    config: { text: string; probes: ConfigProbe[] },
  ): Promise<void> {
    const { sshFolder, files } = this.options;
    if (!isSafeFolder(files.configPath(sshFolder)))
      throw new Error(`the path ${JSON.stringify(sshFolder)} has a character that an ssh config cannot hold`);
    await this.ensureSshFolder();
    const old = await this.currentText();
    await files.makePrivate(this.folder);
    await this.removeStaged();

    const keys = publicKeys(targets);
    if (old === config.text && this.trusted) await this.writeKeys(keys, targets);
    else await this.replaceConfig(config, () => this.writeKeys(keys, targets));
    await this.removeKeys((id) => !keys.has(id));
    await this.include.ensure(config.probes[0]);
  }

  /** Makes the `.ssh` folder when it is missing. A link and a folder of another account are errors. */
  private async ensureSshFolder(): Promise<void> {
    const { sshFolder, files } = this.options;
    const stats = await files.own(sshFolder, "folder");
    if (!stats) await mkdir(sshFolder, { mode: 0o700 });
    else if (files.othersCanWrite(stats)) throw new Error(`others can write to ${sshFolder}`);
  }

  /**
   * The text of the file of this node. Undefined when there is none. A file of another node or of the owner is an error.
   * A file that others can write gives an empty text, so that it is made again: `ssh` refuses it.
   */
  private async currentText(): Promise<string | undefined> {
    const { files, owner } = this.options;
    const stats = await files.own(this.file, "file");
    if (!stats) return undefined;
    const text = await readOwn(this.file);
    if (!text?.startsWith(firstLineStart(owner)))
      throw new Error(`${this.file} was not written by this node, so it stays as it is`);
    return files.othersCanWrite(stats) ? "" : text;
  }

  /** Checks the new text, then writes the files that it names, then puts it in place. */
  private async replaceConfig(
    config: { text: string; probes: ConfigProbe[] },
    writeKeys: () => Promise<void>,
  ): Promise<void> {
    const staged = this.stagedPath();

    try {
      await this.options.files.create(staged, config.text);
      await this.checkAll(staged, config.probes);
      await writeKeys();
      await rename(staged, this.file);
      this.trusted = true;
    } finally {
      await removeQuietly(staged);
    }
  }

  /**
   * Asks `ssh` about each target by name and by account and address, and about a host that is not a target, with the
   * variable and without it. An error in a block shows up only when that block applies, so no question can be left out.
   */
  private async checkAll(file: string, probes: ConfigProbe[]): Promise<void> {
    for (const probe of [{ destination: NOT_A_TARGET }, ...probes]) {
      for (const agent of [CHECK_AGENT, undefined]) {
        const problem = probeProblem(await this.options.check(file, probe.destination, agent), probe, agent);
        // Without the random name of the staged file, the same problem gives the same line.
        if (problem) throw new Error(`the new file was not used: ${problem.replaceAll(file, CONFIG_NAME)}`);
      }
    }
  }

  private async writeKeys(keys: Map<string, string>, targets: readonly TargetSummary[]): Promise<void> {
    for (const [id, text] of keys) await this.replaceFile(keyFileName(id), text);
    await this.replaceFile(KNOWN_HOSTS_NAME, knownHosts(targets));
  }

  /** Puts a file into the folder. The rename replaces a link and does not follow it. */
  private async replaceFile(name: string, text: string): Promise<void> {
    const path = join(this.folder, name);
    if ((await readOwn(path)) === text) return;
    const staged = this.stagedPath();

    try {
      await this.options.files.create(staged, text);
      await rename(staged, path);
    } finally {
      await removeQuietly(staged);
    }
  }

  private stagedPath(): string {
    return join(this.folder, `${STAGED}${randomUUID()}`);
  }

  private async removeStaged(): Promise<void> {
    for (const name of await readdir(this.folder))
      if (name.startsWith(STAGED)) await removeEntry(join(this.folder, name));
  }

  /** Deletes the key files that this node wrote, for the ids that `gone` picks. Another file of the owner stays. */
  private async removeKeys(gone: (targetId: string) => boolean): Promise<void> {
    for (const name of await readdir(this.folder)) {
      const id = /^(.+)\.pub$/.exec(name)?.[1];
      if (id === undefined || !gone(id)) continue;
      const path = join(this.folder, name);
      if ((await readOwn(path))?.endsWith(keyLineEnd(id))) await removeEntry(path);
    }
  }

  /** The config goes first: without it, nothing names the other files. */
  private async removeFiles(): Promise<void> {
    if (!(await entryAt(this.file))) return;
    const { files, sshFolder } = this.options;
    await files.own(sshFolder, "folder");
    await this.currentText();
    await removeEntry(this.file);
    if (!(await files.own(this.folder, "folder"))) return;
    await this.removeStaged();
    await this.removeKeys(() => true);
    await removeEntry(join(this.folder, KNOWN_HOSTS_NAME));
    // A folder that still holds a file of the owner stays.
    await rmdir(this.folder).catch(() => {});
  }
}
