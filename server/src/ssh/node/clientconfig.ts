import { HOST_ID_RE } from "../../shared/hostid";
import { publicKeyBlob } from "../agentproto";
import { ADDRESS_RE, HOST_KEY_RE, isAccount } from "../TargetStore";
import { knownHostsLine } from "./grantconfig";
import type { TargetSummary } from "./SshBroker";

// The text of the ssh config that a node writes for its account (Decision 1 of the design of 2026-12-25), and the rules
// for what `ssh -G` must say about it. The code is pure: ClientConfigFiles.ts has the file work.
//
// One bad line stops every `ssh` of the account, for all hosts. So each value of a target is checked here again, and a
// target with a value that `ssh` could read in another way is left out.

/** The variable with the agent of the instance. The unit of the instance sets it. */
export const AGENT_VARIABLE = "CLAUDE_RC_SSH_AGENT";
/** No braces: with `${...}`, `ssh` refuses the whole file when the variable has no value. */
const AGENT_VALUE = `$${AGENT_VARIABLE}`;

/** The value of the variable in the checks. Nothing listens there: `ssh -G` opens no connection. */
export const CHECK_AGENT = "/run/claude-rc-check/agent.sock";
/** The host that is not a target. RFC 2606 keeps `.invalid` free, so no real host has this name. */
export const NOT_A_TARGET = "claude-rc-check.invalid";

export const KNOWN_HOSTS_NAME = "known_hosts";

type ConnectTarget = TargetSummary & Required<Pick<TargetSummary, "connect">>;

/** The host key types that the hub can check (hostbinding.ts), with their value for `HostKeyAlgorithms`. */
const HOST_KEY_ALGORITHMS = new Map([
  ["ssh-ed25519", "ssh-ed25519"],
  ["ecdsa-sha2-nistp256", "ecdsa-sha2-nistp256"],
  ["ecdsa-sha2-nistp384", "ecdsa-sha2-nistp384"],
  ["ecdsa-sha2-nistp521", "ecdsa-sha2-nistp521"],
  ["ssh-rsa", "rsa-sha2-512,rsa-sha2-256"],
]);

/** The accounts that `Match user` reads as plain text. It reads `*`, `?`, `!` and `,` as patterns. */
const PLAIN_ACCOUNT = /^[A-Za-z0-9._+@-]+$/;
/** A control character can end the line for `ssh`. Newer versions of OpenSSH replace `%` tokens and `${...}` in `User`. */
const UNSAFE_ACCOUNT = /[\p{Cc}%]|\$\{/u;
/** A folder that needs no quotes and holds no token, variable or pattern in any option. On Windows it has a drive. */
const SAFE_FOLDER = /^(?:[A-Za-z]:)?\/[\p{L}\p{N}_./@+=:,-]*$/u;

const algorithmsOf = (hostKey: string) => HOST_KEY_ALGORITHMS.get(hostKey.split(" ")[0] ?? "");

/** True for the blob of an Ed25519 key, the only type that the hub makes. */
function isKeyBlob(blob: Uint8Array): boolean {
  const start = publicKeyBlob(new Uint8Array(32)).subarray(0, -32);
  return blob.length === start.length + 32 && start.every((byte, index) => blob[index] === byte);
}

/** The checks of a target: what is wrong, and whether it is right. */
const TARGET_CHECKS: readonly [string, (target: ConnectTarget) => boolean][] = [
  ["the id", ({ id }) => HOST_ID_RE.test(id)],
  ["the address", ({ address }) => ADDRESS_RE.test(address)],
  ["the account", ({ account }) => isAccount(account) && !UNSAFE_ACCOUNT.test(account)],
  ["the port", ({ connect: { port } }) => Number.isInteger(port) && port >= 1 && port <= 65535],
  ["the host key", ({ connect: { hostKey } }) => HOST_KEY_RE.test(hostKey) && algorithmsOf(hostKey) !== undefined],
  ["the public key", ({ connect: { publicBlob } }) => isKeyBlob(publicBlob)],
];

/** The targets that get a block, and a line for each one that is left out. A target without `connect` is neither. */
function usableTargets(targets: readonly TargetSummary[]): { usable: ConnectTarget[]; skipped: string[] } {
  const usable = new Map<string, ConnectTarget>();
  const skipped: string[] = [];

  for (const target of targets) {
    if (!target.connect) continue;
    const entry = { ...target, connect: target.connect };
    const wrong = TARGET_CHECKS.find(([, holds]) => !holds(entry))?.[0];
    // JSON puts an id with a line break on one line of the log.
    if (wrong) skipped.push(`target ${JSON.stringify(target.id)} is left out: ${wrong} cannot go into an ssh config`);
    else if (usable.has(target.id)) skipped.push(`target ${target.id} is left out: the id is there already`);
    else usable.set(target.id, entry);
  }

  return { usable: [...usable.values()], skipped };
}

/** `ssh` compares host names without case. An account keeps its case. */
const loginOf = ({ account, address }: TargetSummary) => `${account}@${address.toLowerCase()}`;

/** Why a target gets no block for its account and address, or undefined when it can have one. */
function addressProblem(target: ConnectTarget, all: readonly ConnectTarget[]): string | undefined {
  if (!PLAIN_ACCOUNT.test(target.account)) return "the account has a character that ssh can read as a pattern";
  const others = all.filter((other) => other !== target);
  const twin = others.find((other) => loginOf(other) === loginOf(target));
  if (twin) return `target ${twin.id} has the same account and address`;
  // Both blocks would apply, and `ssh` takes the first value of each option.
  if (others.some((other) => other.id === target.address.toLowerCase())) return "its address is the id of a target";
  return undefined;
}

/** One question to `ssh -G`, and what the answer must hold when the variable is set. */
export interface ConfigProbe {
  destination: string;
  /** Each option with its value, as `ssh -G` prints them. Missing for a host that is not a target. */
  expected?: Record<string, string>;
}

/** Runs `ssh -F <file> -G <destination>`, with `agent` as the value of the variable or without the variable. */
export type ConfigCheck = (
  file: string,
  destination: string,
  agent?: string,
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** The start of the first line. It names the node that wrote the file, so that two nodes do not replace each other. */
export const firstLineStart = (owner: string) => `# managed by claude-rc-launcher, node ${JSON.stringify(owner)}.`;

export const keyFileName = (targetId: string) => `${targetId}.pub`;
/** The end of the line in a key file. The node deletes only a file that ends with it. */
export const keyLineEnd = (targetId: string) => ` claude-rc:${targetId}\n`;

function optionsOf({ id, account, address, connect }: ConnectTarget, folder: string): string {
  return [
    `HostName ${address}`,
    `Port ${connect.port}`,
    `User ${account}`,
    `IdentityAgent ${AGENT_VALUE}`,
    `IdentityFile ${folder}/${keyFileName(id)}`,
    "IdentitiesOnly yes",
    `HostKeyAlgorithms ${algorithmsOf(connect.hostKey) ?? ""}`,
    `UserKnownHostsFile ${folder}/${KNOWN_HOSTS_NAME}`,
    "GlobalKnownHostsFile /dev/null",
    "StrictHostKeyChecking yes",
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "ControlMaster no",
    "ControlPath none",
  ]
    .map((line) => `  ${line}\n`)
    .join("");
}

function expectedOf({ id, account, address, connect }: ConnectTarget, folder: string): Record<string, string> {
  return {
    hostname: address,
    port: String(connect.port),
    user: account,
    identityagent: AGENT_VALUE,
    identityfile: `${folder}/${keyFileName(id)}`,
    userknownhostsfile: `${folder}/${KNOWN_HOSTS_NAME}`,
  };
}

/**
 * The text of the included file. `folder` is the absolute path of the key files, and `owner` the state folder of the
 * node. `sessionTest` is the `exec` text of the platform: it holds in a session only, and has no quotes. `skipped` says
 * which targets or address blocks are left out, and why. `probes` are the questions that the text must pass.
 */
export function clientConfig(input: {
  targets: readonly TargetSummary[];
  folder: string;
  owner: string;
  sessionTest: string;
}): { text: string; skipped: string[]; probes: ConfigProbe[] } {
  const { usable, skipped } = usableTargets(input.targets);
  const blocks: string[] = [];
  const probes: ConfigProbe[] = [];

  for (const target of usable) {
    const add = (match: string, destination: string) => {
      blocks.push(`\nMatch ${match} exec "${input.sessionTest}"\n${optionsOf(target, input.folder)}`);
      probes.push({ destination, expected: expectedOf(target, input.folder) });
    };

    add(`originalhost ${target.id}`, target.id);
    // The block of the name covers the address too.
    if (target.address.toLowerCase() === target.id) continue;
    const problem = addressProblem(target, usable);
    if (problem) skipped.push(`target ${target.id} works by its name only: ${problem}`);
    else add(`originalhost ${target.address} user ${target.account}`, `${target.account}@${target.address}`);
  }

  const first = `${firstLineStart(input.owner)} Changes to this file are not kept.\n`;
  return { text: first + blocks.join(""), skipped, probes };
}

/** The pinned host keys. Two targets on one server share a line. */
export function knownHosts(targets: readonly TargetSummary[]): string {
  const lines = usableTargets(targets).usable.map(({ address, connect }) =>
    knownHostsLine(address, connect.port, connect.hostKey),
  );
  return [...new Set(lines)].join("");
}

/** The text of the key file of each target, by target id. */
export function publicKeys(targets: readonly TargetSummary[]): Map<string, string> {
  return new Map(
    usableTargets(targets).usable.map(({ id, connect }) => [
      id,
      `ssh-ed25519 ${Buffer.from(connect.publicBlob).toString("base64")}${keyLineEnd(id)}`,
    ]),
  );
}

/** False for a folder with a space, a quote, `$`, `%` or a pattern: such a path can break the file. */
export function isSafeFolder(folder: string): boolean {
  return SAFE_FOLDER.test(folder);
}

/** Whether an `Include` of one of the paths stands before every other option, so that its values come first. */
export function hasInclude(text: string, paths: readonly string[]): boolean {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const files = /^include(?:\s*=\s*|\s+)(.*)$/i.exec(line)?.[1];
    if (files === undefined) return false;
    if (files.split(/\s+/).some((file) => paths.includes(file.replace(/^"(.*)"$/, "$1")))) return true;
  }

  return false;
}

/** The values of each option in the output of `ssh -G`. */
function optionValues(stdout: string): Map<string, string[]> {
  const values = new Map<string, string[]>();

  for (const line of stdout.split("\n")) {
    const space = line.indexOf(" ");
    if (space < 0) continue;
    const name = line.slice(0, space);
    values.set(name, [...(values.get(name) ?? []), line.slice(space + 1)]);
  }

  return values;
}

/** `ssh` prints a host name in lower case, and the variable as it is or with its value. */
function holds(option: string, expected: string, found: string, agent: string): boolean {
  if (option === "hostname") return found.toLowerCase() === expected.toLowerCase();
  return found === expected || (option === "identityagent" && found === agent);
}

/**
 * What is wrong with an answer of `ssh -G`, or undefined. `agent` is the value that the variable had. Without it, and
 * for a host that is not a target, no block may apply. A block that never applies is a problem too: `ssh` runs the
 * `exec` text in the shell of the account, and says nothing when that shell is `nologin`.
 */
export function probeProblem(
  result: { code: number; stdout: string; stderr: string },
  probe: ConfigProbe,
  agent: string | undefined,
): string | undefined {
  const { destination, expected } = probe;
  if (result.code !== 0)
    return `ssh fails for ${destination} (exit code ${result.code}): ${result.stderr.trim().replace(/\s+/g, " ")}`;
  const values = optionValues(result.stdout);

  if (agent === undefined || !expected) {
    const applies = values.get("identityagent")?.some((found) => found === AGENT_VALUE || found === agent) === true;
    return applies ? `the block applies to ${destination} where it must not` : undefined;
  }

  const wrong = Object.entries(expected).find(
    ([option, value]) => !values.get(option)?.some((found) => holds(option, value, found, agent)),
  );
  return wrong ? `ssh does not take ${wrong[0]} ${wrong[1]} for ${destination}` : undefined;
}
