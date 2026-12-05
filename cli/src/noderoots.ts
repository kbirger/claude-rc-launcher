import path from "node:path";
import type { Flags } from "./args";
import { ExitError } from "./creds";
import { isObject } from "./json";
import { DEFAULT_NODE_CONFIG } from "./nodecmd";
import { realSys, waitForActive } from "./nodesetup";
import type { Sys } from "./nodesetup";

const SERVICE = "claude-rc-launcher";
export const ROOTS_USAGE =
  "usage: claude-rc node roots list | add <dir> | remove <dir> [--config <file>] [--no-restart] [--json]";

export type NodeConfig = Record<string, unknown>;

const instanceOf = (cfg: NodeConfig): Record<string, unknown> => (isObject(cfg.instance) ? cfg.instance : {});

/** Folds `.`, `..`, repeated slashes and a trailing slash. It accepts any entry, so that a root already in the file never blocks a command. */
export function lenientRoot(input: string): string {
  const normalized = path.posix.normalize(input);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

/** The folder that a user passes to `add`: an absolute path without a trailing slash. A relative path or a `..` segment is an error. */
export function normalizeRoot(input: string): string {
  if (!input.startsWith("/")) throw new ExitError(`the folder must be an absolute path: ${JSON.stringify(input)}`, 1);
  if (input.split("/").includes("..")) throw new ExitError(`the folder must not contain "..": ${input}`, 1);
  return lenientRoot(input);
}

/** The roots that the node uses. With no `roots` key the server uses the home of the service user (`server/src/config/parse.ts`). */
export function effectiveRoots(cfg: NodeConfig): { roots: string[]; implicit: boolean } {
  const inst = instanceOf(cfg);
  if (Array.isArray(inst.roots) && inst.roots.length) return { roots: inst.roots.map(String), implicit: false };
  const user = typeof inst.service_user === "string" ? inst.service_user : "root";
  const home = typeof inst.service_home === "string" ? inst.service_home : user === "root" ? "/root" : `/home/${user}`;
  return { roots: [home], implicit: true };
}

const withRoots = (cfg: NodeConfig, roots: string[]): NodeConfig => ({
  ...cfg,
  instance: { ...instanceOf(cfg), roots },
});

export function addRoot(
  cfg: NodeConfig,
  dir: string,
): { cfg: NodeConfig; roots: string[]; seeded?: string; changed: boolean } {
  const root = normalizeRoot(dir);
  const current = effectiveRoots(cfg);
  if (current.roots.map((entry) => lenientRoot(entry)).includes(root))
    return { cfg, roots: current.roots, changed: false };
  const roots = [...current.roots, root];
  return {
    cfg: withRoots(cfg, roots),
    roots,
    ...(current.implicit ? { seeded: current.roots[0] } : {}),
    changed: true,
  };
}

export function removeRoot(cfg: NodeConfig, dir: string): { cfg: NodeConfig; roots: string[] } {
  if (!dir.startsWith("/")) throw new ExitError(`the folder must be an absolute path: ${JSON.stringify(dir)}`, 1);
  const root = lenientRoot(dir);
  const current = effectiveRoots(cfg).roots;
  if (!current.some((entry) => lenientRoot(entry) === root))
    throw new ExitError(`${root} is not a root of this node`, 1);
  const roots = current.filter((entry) => lenientRoot(entry) !== root);
  if (roots.length === 0) throw new ExitError(`${root} is the last root. The node needs at least one root`, 1);
  return { cfg: withRoots(cfg, roots), roots };
}

const withoutRoots = (cfg: NodeConfig): NodeConfig => {
  const { roots: _roots, ...inst } = instanceOf(cfg);
  const { instance: _instance, ...rest } = cfg;
  return { ...rest, ...(Object.keys(inst).length ? { instance: inst } : {}) };
};

/** The new file text. It refuses to return text that does not parse back to `after`, or that changes anything but `instance.roots`. */
export function renderChecked(before: NodeConfig, after: NodeConfig): string {
  const text = Bun.TOML.stringify(after);
  if (!Bun.deepEquals(Bun.TOML.parse(text), after))
    throw new ExitError("the new configuration does not read back the same, so nothing was written", 1);
  if (!Bun.deepEquals(withoutRoots(before), withoutRoots(after)))
    throw new ExitError("the change would alter more than instance.roots, so nothing was written", 1);
  return text;
}

type RootsCommand = { kind: "list" } | { kind: "add" | "remove"; dir: string };

/** `list`, `add <dir>` or `remove <dir>`. Anything else is the usage error. */
function parseRootsArgs(args: string[]): RootsCommand {
  const [sub, dir] = args;
  if (sub === "list" && args.length === 1) return { kind: "list" };
  if ((sub === "add" || sub === "remove") && args.length === 2 && dir) return { kind: sub, dir };
  throw new ExitError(ROOTS_USAGE, 1);
}

/** The node runs as a systemd service on Linux. A change that restarts it needs `systemctl`. */
function checkRootsHost(sys: Sys, command: RootsCommand, restart: boolean): void {
  if (sys.platform !== "linux")
    throw new ExitError(`node roots works on Linux with systemd only (this is ${sys.platform})`, 1);
  if (command.kind !== "list" && restart && !sys.hasCommand("systemctl"))
    throw new ExitError("systemctl was not found. The node runs as a systemd service", 1);
}

/** Reads the configuration file of the node. */
function readNodeConfig(sys: Sys, file: string): NodeConfig {
  if (!file.startsWith("/")) throw new ExitError(`--config must be an absolute path: ${file}`, 1);
  if (!sys.exists(file))
    throw new ExitError(`no node configuration at ${file}. Run this on a node, or pass --config <file>`, 1);

  try {
    const parsed: unknown = Bun.TOML.parse(new TextDecoder().decode(sys.readFile(file)));
    return isObject(parsed) ? parsed : {};
  } catch (error) {
    throw new ExitError(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`, 1);
  }
}

/** `list`: prints the roots, or a JSON list with `--json`. The roots that the node takes by default are marked. */
function printRoots(cfg: NodeConfig, json: boolean, out: (line: string) => void): void {
  const { roots, implicit } = effectiveRoots(cfg);

  if (json) {
    out(JSON.stringify(roots));
    return;
  }

  for (const entry of roots) out(implicit ? `${entry} (default)` : entry);
}

/** The new configuration for `add`, or `undefined` when the folder is a root already. */
function planAdd(sys: Sys, cfg: NodeConfig, dir: string, out: (line: string) => void): RootChange | undefined {
  const root = normalizeRoot(dir);
  const added = addRoot(cfg, root);

  if (!added.changed) {
    out(`${root} is already a root`);
    return undefined;
  }

  if (added.seeded) out(`roots was not set: kept ${added.seeded} as the first root`);
  if (!sys.exists(root)) out(`warning: ${root} does not exist on this machine`);
  return { root, next: added.cfg, report: "added" };
}

function planRemove(cfg: NodeConfig, dir: string): RootChange {
  const root = lenientRoot(dir);
  return { root, next: removeRoot(cfg, root).cfg, report: "removed" };
}

interface RootChange {
  root: string;
  next: NodeConfig;
  report: "added" | "removed";
}

/** The word between the folder and "the roots of" in the report. */
const PREPOSITION: Record<RootChange["report"], string> = { added: "to", removed: "from" };

/** Keeps the old file as `.bak` and writes the new text. The new text is checked before anything is written. */
function writeNodeConfig(sys: Sys, file: string, before: NodeConfig, after: NodeConfig): void {
  const text = renderChecked(before, after);
  if (sys.sudo(["cp", "-p", file, `${file}.bak`]).code !== 0) throw new ExitError(`backing up ${file} failed`, 1);
  if (sys.sudo(["tee", file], text).code !== 0) throw new ExitError(`writing ${file} failed`, 1);
}

/** Restarts the service and waits until it is active. A failure says how to go on by hand. */
async function restartNode(sys: Sys, file: string, out: (line: string) => void): Promise<void> {
  const hand = `sudo systemctl restart ${SERVICE}`;

  if (sys.sudo(["systemctl", "restart", SERVICE]).code !== 0) {
    throw new ExitError(`${file} was changed, but the service did not restart. Run: ${hand}`, 1);
  }

  if (await waitForActive(sys)) return;
  const log = sys.sudo(["journalctl", "-u", SERVICE, "-n", "15", "--no-pager"]).stdout.trim();
  if (log) out(log);
  throw new ExitError(
    `${file} was changed, but ${SERVICE} did not become active and stay active within 30 seconds. The old file is at ${file}.bak. To restore it, run: sudo cp -p ${file}.bak ${file} && ${hand}`,
    1,
  );
}

/** `claude-rc node roots`: lists, adds or removes the root folders in the configuration of this node, then restarts the service. */
export async function nodeRoots(options: {
  args: string[];
  flags: Flags;
  out: (line: string) => void;
  sys?: Sys;
}): Promise<void> {
  const sys = options.sys ?? realSys;
  const { flags, out } = options;
  const restart = !flags["no-restart"];
  const command = parseRootsArgs(options.args);
  checkRootsHost(sys, command, restart);
  const file = flags.config ?? DEFAULT_NODE_CONFIG;
  const cfg = readNodeConfig(sys, file);

  if (command.kind === "list") {
    printRoots(cfg, !!flags.json, out);
    return;
  }

  const change = command.kind === "add" ? planAdd(sys, cfg, command.dir, out) : planRemove(cfg, command.dir);
  if (!change) return;
  writeNodeConfig(sys, file, cfg, change.next);
  out(`${change.report} ${change.root} ${PREPOSITION[change.report]} the roots of ${file}`);

  if (!restart) {
    out(`the service was not restarted. Run: sudo systemctl restart ${SERVICE}`);
    return;
  }

  await restartNode(sys, file, out);
}
