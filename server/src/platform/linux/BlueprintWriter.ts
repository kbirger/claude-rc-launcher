import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import type { AuthentikBlueprintSettings } from "../../config";
import type { BlueprintIo } from "./authentikupdate";

/** The blueprint file in the watched folder. */
export const BLUEPRINT_FILE = "sudo.yaml";
/** The copy of the old file. It lies outside the watched folder, because authentik applies every `.yaml` file in it. */
export const BLUEPRINT_PREV = "/var/lib/claude-rc-launcher/authentik/sudo.yaml.prev";

/**
 * What authentik 2026.8.4 stores in `last_applied_hash` of a blueprint instance: the lowercase hex of the SHA-512 of the
 * file bytes (`sha512(content).hexdigest()` in `authentik/blueprints/v1/tasks.py`, where the hash is made and compared).
 */
export const blueprintHash = (bytes: Uint8Array): string => createHash("sha512").update(bytes).digest("hex");

/** The blueprint step cannot go on. The message says why, without the repair advice. */
export class BlueprintFailure extends Error {}

export interface WrittenBlueprint {
  /** The view token of the read-back. */
  token: string;
  /** False when the file in the folder already was the release file. */
  wrote: boolean;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The write half of the blueprint step: it checks the token and the folder, and puts the release file in the watched
 * folder. The file is replaced only by a rename of a dot file in the same folder, so authentik never sees half a file.
 * The old file is kept at `BLUEPRINT_PREV`, outside the folder.
 */
export class BlueprintWriter {
  private readonly target: string;

  constructor(
    private readonly io: BlueprintIo,
    private readonly settings: AuthentikBlueprintSettings,
    private readonly log: (line: string) => void,
  ) {
    this.target = path.join(settings.folder, BLUEPRINT_FILE);
  }

  /** Throws BlueprintFailure when the token or the folder cannot be used, or when the file cannot be written. */
  write(yaml: Uint8Array): WrittenBlueprint {
    try {
      const token = BlueprintWriter.readToken(this.io, this.settings);
      this.checkFolder();
      return { token, wrote: this.putFile(yaml) };
    } catch (error) {
      if (error instanceof BlueprintFailure) throw error;
      throw new BlueprintFailure(`the authentik blueprint was not written: ${message(error)}`);
    }
  }

  /**
   * The view token. Read here, not at config load, so that a bad token file shows in the result of the step and does not
   * stop the agent. Throws BlueprintFailure when the file cannot be used.
   */
  static readToken(io: BlueprintIo, { tokenFile }: AuthentikBlueprintSettings): string {
    let token: string;

    try {
      io.assertOwnerOnly?.(tokenFile);
      token = new TextDecoder().decode(io.readFile(tokenFile)).trim();
    } catch (error) {
      throw new BlueprintFailure(`the authentik token file ${tokenFile} cannot be used: ${message(error)}`);
    }

    if (token === "") throw new BlueprintFailure(`the authentik token file ${tokenFile} is empty`);
    return token;
  }

  private checkFolder(): void {
    const { folder } = this.settings;

    if (!this.io.exists(folder)) {
      throw new BlueprintFailure(
        `the authentik blueprint folder ${folder} does not exist, so the blueprint was not written`,
      );
    }

    try {
      this.io.assertRootOnlyFolder?.(folder);
    } catch (error) {
      throw new BlueprintFailure(
        `the authentik blueprint folder ${folder} is not safe, so the blueprint was not written: ${message(error)}`,
      );
    }
  }

  /** Gives true when it wrote the file, and false when the file already was the release file. */
  private putFile(yaml: Uint8Array): boolean {
    if (this.io.exists(this.target) && blueprintHash(this.io.readFile(this.target)) === blueprintHash(yaml)) {
      this.log("the authentik blueprint is up to date");
      return false;
    }

    this.keepOldFile();
    this.replaceFile(yaml);
    this.log(`wrote the authentik blueprint to ${this.target}`);
    return true;
  }

  private keepOldFile(): void {
    if (!this.io.exists(this.target)) return;
    this.io.mkdirp(path.dirname(BLUEPRINT_PREV));
    this.io.writeFile(BLUEPRINT_PREV, this.io.readFile(this.target), 0o600);
    this.log(`copied the old authentik blueprint to ${BLUEPRINT_PREV}`);
  }

  private replaceFile(yaml: Uint8Array): void {
    const temporary = path.join(this.settings.folder, `.${BLUEPRINT_FILE}.${randomBytes(6).toString("hex")}`);

    try {
      this.io.writeFile(temporary, yaml, 0o644);
      this.io.rename(temporary, this.target);
    } catch (error) {
      this.removeQuietly(temporary);
      throw error;
    }
  }

  private removeQuietly(file: string): void {
    try {
      this.io.remove(file);
    } catch {
      // the write error is the one that counts
    }
  }
}
