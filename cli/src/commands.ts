import { CommandRun, need } from "./commandrun";
import type { CommandInput, Instance } from "./commandrun";
import { ExitError } from "./creds";
import { sanitizeLine, table } from "./format";
import { cloneCommand, startCommand } from "./instancecmds";
import { ghLoginCommand, reposCommand } from "./repocmds";
import { settingsCommand } from "./settingscmd";

export { shellQuote } from "./commandrun";

interface HostInfo {
  id: string;
  name: string;
  status: string;
  error?: string;
}

interface DirListing {
  path: string;
  parent: string | null;
  dirs: { name: string; path: string; trusted?: boolean }[];
}

export type CommandName =
  | "whoami"
  | "hosts"
  | "ls"
  | "mkdir"
  | "list"
  | "start"
  | "stop"
  | "logs"
  | "clone"
  | "repos"
  | "gh-login"
  | "settings";

/** The same text as on the web card: "300 MB" below 1 GiB, "1.2 GB" from there. */
const formatMemory = (bytes: number): string =>
  bytes < 1024 ** 3 ? `${Math.round(bytes / 1024 ** 2)} MB` : `${(bytes / 1024 ** 3).toFixed(1)} GB`;

const memoryCell = (instance: Instance) => (instance.memory === undefined ? "-" : formatMemory(instance.memory));

const settingsCell = (instance: Instance) =>
  instance.settings
    ? `session:${instance.settings.createSession ? "on" : "off"} spawn:${sanitizeLine(instance.settings.spawnMode)}`
    : "-";

interface Column {
  title: string;
  cell: (instance: Instance) => string;
}

/** The columns of the instance list. MEMORY and USER show only when an instance has them. */
function instanceColumns(list: Instance[]): Column[] {
  return [
    { title: "ID", cell: (instance) => instance.id },
    { title: "NAME", cell: (instance) => instance.name },
    { title: "STATE", cell: (instance) => instance.state },
    ...(list.some((instance) => instance.memory !== undefined) ? [{ title: "MEMORY", cell: memoryCell }] : []),
    ...(list.some((instance) => instance.user)
      ? [{ title: "USER", cell: (instance: Instance) => instance.user ?? "" }]
      : []),
    { title: "SETTINGS", cell: settingsCell },
    { title: "PATH", cell: (instance) => instance.path },
  ];
}

async function whoami(run: CommandRun): Promise<void> {
  const me = await run.hub.request<{ name: string; username?: string; sub: string }>("GET", "/cli/api/me");
  run.show(me, () => `${me.name} (${me.username ?? me.sub})`);
}

async function hosts(run: CommandRun): Promise<void> {
  const hostList = await run.hub.request<HostInfo[]>("GET", "/cli/api/hosts");
  run.show(hostList, () =>
    table([
      ["ID", "NAME", "STATUS"],
      ...hostList.map((hostInfo) => [
        hostInfo.id,
        hostInfo.name,
        hostInfo.error ? `${hostInfo.status}: ${hostInfo.error}` : hostInfo.status,
      ]),
    ]),
  );
}

async function list(run: CommandRun): Promise<void> {
  const instances = await run.hub.request<Instance[]>("GET", `${run.host}/instances`);
  const columns = instanceColumns(instances);
  run.show(instances, () =>
    table([
      columns.map((column) => column.title),
      ...instances.map((instance) => columns.map((column) => column.cell(instance))),
    ]),
  );
}

async function stop(run: CommandRun): Promise<void> {
  need(run.args, 1, "stop <id>");
  await run.hub.request("DELETE", `${run.host}/instances/${encodeURIComponent(run.args[0])}`);
  if (!run.flags.json) run.out(`stopped ${run.args[0]}`);
}

async function logs(run: CommandRun): Promise<void> {
  need(run.args, 1, "logs <id> [--lines <n>]");
  const { lines } = run.flags;
  if (lines !== undefined && !/^-?\d+$/.test(lines)) throw new ExitError("--lines must be an integer", 1);
  const query = lines !== undefined ? `?lines=${lines}` : "";
  const response = await run.hub.request<{ log: string }>(
    "GET",
    `${run.host}/instances/${encodeURIComponent(run.args[0])}/logs${query}`,
  );
  run.show(response, () => response.log);
}

async function ls(run: CommandRun): Promise<void> {
  const { user } = run.flags;
  const query = [
    run.args.length > 0 ? `path=${encodeURIComponent(run.args[0])}` : "",
    user !== undefined ? `user=${encodeURIComponent(user)}` : "",
  ]
    .filter(Boolean)
    .join("&");
  const dirListing = await run.hub.request<DirListing>("GET", `${run.host}/fs${query ? `?${query}` : ""}`);
  run.show(dirListing, () =>
    dirListing.dirs.map((dir) => (dir.trusted === false ? `${dir.path} \u{1F512}` : dir.path)).join("\n"),
  );
}

async function mkdir(run: CommandRun): Promise<void> {
  need(run.args, 2, "mkdir <parent> <name> [--user <u>]");
  await run.requireUserSupport();
  const { user } = run.flags;
  const body = { parent: run.args[0], name: run.args[1], ...(user !== undefined ? { user } : {}) };
  const response = await run.hub.request<{ path: string }>("POST", `${run.host}/fs/mkdir`, body);
  run.show(response, () => response.path);
}

const COMMANDS: Record<CommandName, (run: CommandRun) => Promise<void>> = {
  whoami,
  hosts,
  list,
  start: startCommand,
  settings: settingsCommand,
  stop,
  logs,
  ls,
  mkdir,
  clone: cloneCommand,
  repos: reposCommand,
  "gh-login": ghLoginCommand,
};

/** Runs one instance, filesystem or host-list command against the hub. */
export async function runCommand(name: CommandName, input: CommandInput): Promise<void> {
  const run = new CommandRun(input);
  if (input.flags.user === "") throw new ExitError("--user must not be empty", 1);
  await COMMANDS[name](run);
}
