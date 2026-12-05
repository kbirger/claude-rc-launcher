import { PathRules } from "../shared/PathRules";
import { absRefused, within } from "../shared/paths";
import { isRecord } from "./transcript";

/** One write or edit that a `tool_use` block asks for. */
export interface Use {
  path: string;
  inside: boolean;
  tool: "write" | "edit";
  at: string;
}

/** A `tool_use` block of a file tool: its id (any value, it can be missing), the tool name and the use. */
export interface FileCall {
  id: unknown;
  name: string;
  use: Use;
}

type ToolUseBlock = Record<string, unknown> & { input: Record<string, unknown>; name: string };

/** True for a `tool_use` block with a tool name and an input object. */
function isToolUse(block: unknown): block is ToolUseBlock {
  return isRecord(block) && block.type === "tool_use" && isRecord(block.input) && typeof block.name === "string";
}

const FILE_PATH_TOOLS = new Set(["Write", "Edit", "MultiEdit"]);

/** The path of a call, as the tool names it: `notebook_path` for NotebookEdit, `file_path` for the other file tools. */
function pathOf(name: string, input: Record<string, unknown>): unknown {
  if (name === "NotebookEdit") return input.notebook_path;
  return FILE_PATH_TOOLS.has(name) ? input.file_path : undefined;
}

/**
 * Reads the `tool_use` blocks of Write, Edit, MultiEdit and NotebookEdit. A relative path is resolved against the
 * session folder. A path that `absRefused` refuses (the state folders, /proc, /sys and /dev, and on Windows a path
 * that is not a drive-letter path) is left out, so the list shows only what the `abs` gate serves.
 */
export class FileCallReader {
  private readonly rules: PathRules;
  private readonly root: string;

  constructor(
    root: string,
    private readonly platform: NodeJS.Platform,
    private readonly dirs: readonly string[] | undefined,
  ) {
    this.rules = PathRules.for(platform);
    this.root = this.rules.resolve(root);
  }

  /** The call of a block, or undefined when the block is not a file tool call, has no usable path or is refused. */
  read(block: unknown, timestamp: unknown): FileCall | undefined {
    if (!isToolUse(block)) return undefined;
    const { name } = block;
    const raw = pathOf(name, block.input);
    if (typeof raw !== "string" || raw.length === 0) return undefined;
    const resolved = this.rules.resolve(this.root, raw);
    if (absRefused(resolved, { platform: this.platform, dirs: this.dirs })) return undefined;
    const use: Use = {
      path: resolved,
      inside: within(resolved, this.root),
      tool: name === "Write" ? "write" : "edit",
      at: typeof timestamp === "string" ? timestamp : "",
    };
    return { id: block.id, name, use };
  }
}
