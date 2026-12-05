import path from "node:path";
import { HOST_ID_RE } from "../../server/src/shared/hostid";
import { keyFileProblem } from "../../server/src/ssh/TargetStore";
import type { Flags } from "./args";
import { ExitError } from "./creds";

export const SYSTEM_TYPES = ["linux", "windows", "synology", "dropbear"];
// The same rules as the hub. A value that starts with "-" would be read by ssh as an option.
export const ADDRESS_RE = /^[A-Za-z0-9_.:][A-Za-z0-9._:-]{0,254}$/;
export const ACCOUNT_RE = /^[A-Za-z0-9_.][^\s"',\\]{0,127}$/;
export const DEFAULT_PORT = 22;

export const SSH_TARGET_USAGE =
  "usage: claude-rc ssh target add <id> --type <type> --account <user> --node <ids> (--address <host> --identity <file> | --managed <host id>) [--port <n>] [--key-file <name>] [--fingerprint <f>] [--provisioner] [--no-test]\n--managed local needs --address: the LAN address of this machine as the other nodes see it\n--provisioner (an external linux, synology or dropbear target) also installs the provisioner key, so that the hub changes the node list later with one approval. On a dropbear target (Asuswrt-Merlin) the key list is in nvram and the script in /jffs/scripts";

/** What `ssh target add` was asked to do, after every flag is checked. */
export interface AddRequest {
  id: string;
  /** A managed target is on a node of the hub: its key file is changed by that node, and no ssh runs here. */
  isManaged: boolean;
  type: string;
  account: string;
  address: string | undefined;
  /** The absolute path of `--identity`, or an empty text for a managed target. */
  keyFile: string;
  keyFileName: string | undefined;
  managedHost: string | undefined;
  nodes: string[];
  port: number;
  portGiven: boolean;
}

const usage = (reason?: string) => new ExitError(reason ? `${SSH_TARGET_USAGE}\n${reason}` : SSH_TARGET_USAGE, 1);

/** The two flags of the key: a managed target has none, and an external one may not give an empty one. */
function checkIdentityFlag(flags: Flags): void {
  if (flags.managed !== undefined && flags.identity !== undefined) throw usage("--managed does not take --identity");
  if (flags.identity === "") throw usage("--identity is empty");
}

/** The flags that every add needs, and the ones that an external add needs in addition. */
function requiredFlags(flags: Flags): { type: string; account: string; node: string } {
  const { type, account, node } = flags;
  if (type === undefined || account === undefined || node === undefined) throw usage();
  const isManaged = flags.managed !== undefined;
  if (!isManaged && (flags.address === undefined || flags.identity === undefined)) throw usage();
  return { type, account, node };
}

/** The values that go to the hub or to ssh must look as the hub expects. */
function checkValues(flags: Flags, type: string, account: string): void {
  if (!SYSTEM_TYPES.includes(type)) throw usage(`--type must be one of ${SYSTEM_TYPES.join(", ")}`);
  if (!ACCOUNT_RE.test(account)) throw usage("--account is not valid");
  if (flags.address !== undefined && !ADDRESS_RE.test(flags.address)) throw usage("--address is not valid");
  if (flags.managed !== undefined && !HOST_ID_RE.test(flags.managed)) throw usage("--managed is not a host id");
}

/** The same rule as the hub: a managed linux or synology target, and a name that starts with authorized_keys. */
function checkKeyFileName(name: string | undefined, type: string, isManaged: boolean): void {
  if (name === undefined) return;
  const bad = keyFileProblem(name, type, isManaged);
  if (bad) throw usage(`--key-file: ${bad}`);
}

function checkProvisionerFlag(flags: Flags, type: string, isManaged: boolean): void {
  if (!flags.provisioner) return;
  if (isManaged) throw usage("--provisioner does not work with --managed: a managed node keeps its own key file");
  if (type === "windows") throw usage("--provisioner does not work with a windows target: the script needs sh");
}

function parseNodes(text: string): string[] {
  const nodes = text.split(",");
  if (nodes.length === 0 || !nodes.every((node) => HOST_ID_RE.test(node))) throw usage("--node must list host ids");
  return nodes;
}

function parsePort(text: string | undefined): number {
  const port = text === undefined ? DEFAULT_PORT : Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw usage("--port must be a number from 1 to 65535");
  return port;
}

/** Checks the flags of `ssh target add` in the order of the usage text. Nothing is sent before they are all right. */
export function parseAddFlags(id: string, flags: Flags): AddRequest {
  const isManaged = flags.managed !== undefined;
  checkIdentityFlag(flags);
  if (!HOST_ID_RE.test(id)) throw usage("the target id is not valid");
  const { type, account, node } = requiredFlags(flags);
  checkValues(flags, type, account);
  const keyFileName = flags["key-file"];
  checkKeyFileName(keyFileName, type, isManaged);
  checkProvisionerFlag(flags, type, isManaged);
  const nodes = parseNodes(node);
  const port = parsePort(flags.port);

  return {
    id,
    isManaged,
    type,
    account,
    address: flags.address,
    // An absolute path cannot start with a dash, so ssh never reads it as an option.
    keyFile: flags.identity ? path.resolve(flags.identity) : "",
    keyFileName,
    managedHost: flags.managed,
    nodes,
    port,
    portGiven: flags.port !== undefined,
  };
}
