import { MANAGED_KEY_FILE } from "../../ssh";
import type { SshdDropin } from "../../ssh";

/**
 * A node that was installed before the drop-in existed has an sshd that does not read the dedicated key file. Then
 * each new managed Linux target on it fails, so the start says it once. It needs root, because `sshd -T` reads the
 * host keys. It never throws: a failed check is one log line too.
 */
export class SshdReadCheck {
  constructor(
    private readonly sshd: SshdDropin | undefined,
    private readonly isRoot: () => boolean,
    private readonly log: (line: string) => void,
  ) {}

  async run(): Promise<void> {
    if (!this.sshd || !this.isRoot()) return;

    try {
      if (!(await this.sshd.check()).reads) this.log(this.notReadLine());
    } catch (error) {
      this.log(this.failedLine(error));
    }
  }

  private notReadLine(): string {
    return `ssh: sshd does not read ~/.ssh/${MANAGED_KEY_FILE}, so a new managed Linux target on this node fails. Run on this machine: sudo claude-rc node sshd install`;
  }

  private failedLine(error: unknown): string {
    // "Nothing was changed." belongs to the install text. The start changes nothing anyway.
    const detail = (error instanceof Error ? error.message : String(error))
      .replace(/\s*Nothing was changed\.\s*$/, "")
      .replace(/\.$/, "");
    return `ssh: cannot check that sshd reads ~/.ssh/${MANAGED_KEY_FILE}: ${detail}. To check by hand, run: sudo claude-rc node sshd check`;
  }
}
