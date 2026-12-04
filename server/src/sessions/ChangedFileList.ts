import { join } from "node:path";
import { within } from "../shared/paths";
import type { ChangedFile } from "./gitchanges";

/** The changed files of one session folder, each path once, with a limit on how many are kept. The first change of a path wins. */
export class ChangedFileList {
  private readonly files = new Map<string, ChangedFile>();

  /** `label` is the session folder that the paths start with. */
  constructor(
    private readonly label: string,
    private readonly max: number,
  ) {}

  get full(): boolean {
    return this.files.size >= this.max;
  }

  add(path: string, at: string, state: ChangedFile["state"]): void {
    const full = join(this.label, path);
    // A path from git never leaves the folder. The check is cheap and keeps it so.
    if (!within(full, this.label) || this.files.has(full)) return;
    this.files.set(full, {
      path: full,
      inside: true,
      tool: state === "uncommitted" ? "edit" : "write",
      at,
      confirmed: true,
      state,
    });
  }

  /** The files, newest change first. */
  newestFirst(): ChangedFile[] {
    return [...this.files.values()].sort((left, right) => (left.at < right.at ? 1 : left.at > right.at ? -1 : 0));
  }
}
