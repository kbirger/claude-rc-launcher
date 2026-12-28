import type { Config } from "../../config";
import { argsWith, instanceId, isValidName, settingsFromArgs } from "../../instances";
import type { InstanceSettings } from "../../instances";
import { USER_NAME_RE } from "../../shared/users";
import type { SystemUser } from "../../shared/users";
import { AGENT_VARIABLE } from "../../ssh";
import { ExecWordSplitter } from "./ExecWordSplitter";

const MARKER = "# managed-by: claude-rc-launcher path=";

/** The socket of the SSH agent of an instance, in the folder of the instance. */
export const AGENT_SOCKET = "agent.sock";

/** The top folder of a system-scope node for SSH sockets and grant files. Each instance has a folder of its own in it. */
export const SSH_RUN_DIR = "/run/claude-rc-ssh";
const SSH_RUN_NAME = "claude-rc-ssh";

/** What `sshRunDir` reads from the process. */
export interface RunDirProcess {
  env: Record<string, string | undefined>;
  uid: number | undefined;
}

/**
 * The top folder for SSH sockets and grant files. A system-scope node uses `/run/claude-rc-ssh`, which only root can
 * make. A user-scope node runs as its one account, so it uses the runtime folder of that account
 * (`$XDG_RUNTIME_DIR`, else `/run/user/<uid>`), which the sessions of the same account can enter.
 */
export function sshRunDir(cfg: Pick<Config, "scope">, proc: RunDirProcess): string {
  if (cfg.scope !== "user") return SSH_RUN_DIR;
  const runtime = proc.env.XDG_RUNTIME_DIR;
  if (runtime?.startsWith("/")) return `${runtime.replace(/\/+$/, "")}/${SSH_RUN_NAME}`;
  if (proc.uid === undefined) throw new Error("user scope needs XDG_RUNTIME_DIR or a uid for the SSH folder");
  return `/run/user/${String(proc.uid)}/${SSH_RUN_NAME}`;
}

/**
 * Whether an account is the account of the node: the one that the node process runs as. The node writes its ssh config
 * into the home of that account only, so only the instances of that account get an agent. The line in the unit and the
 * agent follow this one rule. In user scope there is no other account.
 */
export function isNodeAccount(
  cfg: Pick<Config, "scope">,
  uid: number | undefined,
  ownUid: number | undefined,
): boolean {
  return cfg.scope === "user" || (uid !== undefined && uid === ownUid);
}

const SSH_CONTROL_KEY = "CLAUDE_RC_SSH_CONTROL";
/**
 * Which requests the control socket serves: `ssh`, `sudo` or `ssh,sudo`. The socket exists when one of them is on, so
 * the control line alone cannot tell them apart. A unit with the control line and no such line is from before sudo
 * and reads as SSH only.
 */
const CONTROL_ALLOW_KEY = "CLAUDE_RC_CONTROL_ALLOW";

const CONTROL_RE = /[\p{Cc}\u2028\u2029]/u;

export function unitName(id: string): string {
  return `claude-rc-${id}.service`;
}

function safe(label: string, text: string): string {
  if (CONTROL_RE.test(text)) throw new Error(`${label} contains control characters`);
  return text;
}

/** Escape for unquoted-or-quoted ExecStart words: %, $, \ and ". */
export function execWord(arg: string): string {
  safe("ExecStart argument", arg);
  const esc = arg.replace(/%/g, "%%").replace(/\$/g, "$$$$").replace(/[\\]/g, "\\\\").replace(/"/g, '\\"');
  return /^[A-Za-z0-9_@:,./=+-]+$/.test(arg) ? esc : `"${esc}"`;
}

export function envLine(key: string, value: string): string {
  safe(`Environment ${key}`, value);
  const esc = value.replace(/%/g, "%%").replace(/[\\]/g, "\\\\").replace(/"/g, '\\"');
  return `Environment="${key}=${esc}"`;
}

export interface RunAs {
  user: string;
  home: string;
  path: string;
  claudeBin: string;
}

export function defaultRunAs(cfg: Config): RunAs {
  return { user: cfg.serviceUser, home: cfg.serviceHome, path: cfg.servicePath, claudeBin: cfg.claudeBin };
}

export function runAsFor(_cfg: Config, systemUser: SystemUser): RunAs {
  if (!USER_NAME_RE.test(systemUser.name)) throw new Error("invalid service user");
  return {
    user: systemUser.name,
    home: systemUser.home,
    path: `${systemUser.home}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    claudeBin: `${systemUser.home}/.local/bin/claude`,
  };
}

export function parseUnitUser(content: string): string | null {
  const match = /^User=(.+)$/m.exec(content);
  return match ? match[1] : null;
}

/** What a unit can differ in beyond the folder and the name: the user it runs as, and the settings of the instance. */
export interface UnitOptions {
  /** Default: the service user of the config. */
  runAs?: RunAs;
  settings?: InstanceSettings;
  /** The top folder of the control sockets, as `sshRunDir` gives it. Default: `/run/claude-rc-ssh`. */
  sshDir?: string;
  /** Whether the instance runs as the account of the node (`isNodeAccount`). Only then it has an agent. Default: false. */
  sameAccount?: boolean;
}

function checkPath(absPath: string): void {
  safe("path", absPath);
  if (!absPath.startsWith("/")) throw new Error("path must be absolute");
  if (absPath.includes("\\")) throw new Error("path must not contain backslashes");
  if (absPath !== absPath.trim()) throw new Error("path must not have leading or trailing whitespace");
}

function checkedUser(runAs: RunAs): string {
  const user = safe("User", runAs.user);
  if (/\s/.test(user) || user.includes("\\") || user.includes("=")) throw new Error("invalid service user");
  return user;
}

/** The marker, the [Unit] section and the start of [Service] up to the environment of the instance. */
function serviceLines(cfg: Config, absPath: string, runAs: RunAs, user: string): string[] {
  return [
    `${MARKER}${absPath}`,
    "[Unit]",
    "Description=Claude Code Remote Control Server",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    ...(cfg.scope === "user" ? [] : [`User=${user}`]),
    `WorkingDirectory=${absPath.replace(/%/g, "%%")}`,
    envLine("HOME", runAs.home),
    envLine("PATH", runAs.path),
    ...(cfg.sshAuthSock ? [envLine("SSH_AUTH_SOCK", cfg.sshAuthSock)] : []),
  ];
}

/** The two lines that open the control socket of an instance, when SSH or sudo requests are on. */
function controlLines(folder: string, settings: InstanceSettings | undefined): string[] {
  if (!settings?.sshRequests && !settings?.sudoRequests) return [];
  const allowed = [settings.sshRequests ? "ssh" : "", settings.sudoRequests ? "sudo" : ""].filter(Boolean);
  return [envLine(SSH_CONTROL_KEY, `${folder}/control.sock`), envLine(CONTROL_ALLOW_KEY, allowed.join(","))];
}

/** The line of the SSH agent, when SSH requests are on for an instance of the account of the node. */
function agentLines(folder: string, { settings, sameAccount }: UnitOptions): string[] {
  return settings?.sshRequests && sameAccount ? [envLine(AGENT_VARIABLE, `${folder}/${AGENT_SOCKET}`)] : [];
}

/** The line of a unit that names the SSH agent of the instance. */
export function unitAgentLine(content: string): string | undefined {
  return new RegExp(`^Environment="${AGENT_VARIABLE}=.*$`, "m").exec(content)?.[0];
}

function execStartLine(cfg: Config, name: string, runAs: RunAs, settings: InstanceSettings | undefined): string {
  const exec = [
    runAs.claudeBin,
    "remote-control",
    "--name",
    name,
    ...(settings ? argsWith(cfg.claudeRcArgs, settings) : cfg.claudeRcArgs),
  ]
    .map(execWord)
    .join(" ");
  return `ExecStart=${exec}`;
}

export function renderUnit(cfg: Config, absPath: string, name: string, options: UnitOptions = {}): string {
  const runAs = options.runAs ?? defaultRunAs(cfg);
  if (!isValidName(name)) throw new Error("invalid instance name");
  checkPath(absPath);
  const user = checkedUser(runAs);
  const folder = `${options.sshDir ?? SSH_RUN_DIR}/${instanceId(absPath)}`;

  return [
    ...serviceLines(cfg, absPath, runAs, user),
    ...controlLines(folder, options.settings),
    ...agentLines(folder, options),
    execStartLine(cfg, name, runAs, options.settings),
    "StandardOutput=null",
    "StandardError=journal",
    "Restart=always",
    "RestartSec=10",
    "",
    "[Install]",
    cfg.scope === "user" ? "WantedBy=default.target" : "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

export function parseManaged(fileContent: string): { path: string } | null {
  const first = fileContent.split("\n", 1)[0] ?? "";
  if (!first.startsWith(MARKER)) return null;
  const path = first.slice(MARKER.length);
  return path ? { path } : null;
}

/** Split an ExecStart value into words. It undoes execWord: quotes, backslash escapes, %% and $$. */
export function execWords(value: string): string[] {
  return new ExecWordSplitter(value).split();
}

/** Read the instance settings from the ExecStart line. The flags come after "--name <value>". */
export function parseUnitSettings(content: string): InstanceSettings {
  const match = /^ExecStart=(.*)$/m.exec(content);
  const words = match ? execWords(match[1]) : [];
  const position = words.indexOf("--name");
  const fromArgs = settingsFromArgs(position >= 0 ? words.slice(position + 2) : []);
  // A unit from before the settings has no such line and reads as off.
  const hasControl = new RegExp(`^Environment="${SSH_CONTROL_KEY}=`, "m").test(content);
  const allow = new RegExp(`^Environment="${CONTROL_ALLOW_KEY}=([^"]*)"`, "m").exec(content)?.[1];
  if (!hasControl) return { ...fromArgs, sshRequests: false, sudoRequests: false };
  if (allow === undefined) return { ...fromArgs, sshRequests: true, sudoRequests: false };
  const allowed = allow.split(",");
  return { ...fromArgs, sshRequests: allowed.includes("ssh"), sudoRequests: allowed.includes("sudo") };
}
