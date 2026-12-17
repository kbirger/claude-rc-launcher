/**
 * A software signer for device tickets, for tests of device-signed sudo without a phone. The key is a P-256 private
 * JWK in a file.
 *
 *   bun scripts/dev/sudo-device-sign.ts keygen <file>
 *   bun scripts/dev/sudo-device-sign.ts add --key <file> --hub <url> --name <device name> [--approver <name>]
 *   bun scripts/dev/sudo-device-sign.ts sign --key <file> --hub <url> --request <id> --approver <name>
 *   bun scripts/dev/sudo-device-sign.ts sign-change --key <file> --hub <url> --change <id> --approver <name>
 *
 * `add`, `sign` and `sign-change` use the login of `claude-rc` (`claude-rc login`), which must be an admin of the hub.
 */
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { ExitError, LOGIN_MESSAGE, credsPath, loadCreds, saveCreds } from "../../cli/src/creds";
import { hubClient } from "../../cli/src/hub";
import { renew } from "../../cli/src/oidc";
import { deviceId, fingerprint, publicKeyOf, shortFingerprint } from "../../server/src/sudo/hub/change";
import type { DeviceKey } from "../../server/src/sudo/hub/change";

export const NO_HARDWARE_NOTICE =
  "note: a key in a file gives none of the hardware proof of a phone. Use it for tests only.";

/** The issuer and audience that the helper takes for a device ticket (elevate/internal/ticket/signer.go). */
const DEVICE_ISSUER = "claude-rc-device";
const DEVICE_AUDIENCE = "claude-rc-elevate";
/** The life of a ticket, in seconds. The helper allows 600 for a request. */
const TICKET_LIFE_SECONDS = 300;

/** A P-256 private key as a JWK: the public members and `d`. */
export interface PrivateJwk extends DeviceKey {
  d: string;
}

export interface KeyPair {
  privateJwk: PrivateJwk;
  publicKey: DeviceKey;
}

export function generateKey(): KeyPair {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const exported = privateKey.export({ format: "jwk" });
  // eslint-disable-next-line id-length -- `d` is the private member name that the JWK format defines
  const privateJwk = { ...publicKeyOf(exported as unknown as DeviceKey), d: String(exported.d) };

  return { privateJwk, publicKey: publicKeyOf(privateJwk) };
}

/** Reads a key file. It throws when the file is no P-256 private key. */
export function loadKey(file: string): KeyPair {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PrivateJwk>;
  if (parsed.kty !== "EC" || parsed.crv !== "P-256" || !parsed.x || !parsed.y || !parsed.d)
    throw new ExitError(`${file} is not a P-256 private JWK (it needs kty, crv, x, y and d)`, 1);
  // eslint-disable-next-line id-length -- `d` is the private member name that the JWK format defines
  const privateJwk = { ...publicKeyOf(parsed as DeviceKey), d: parsed.d };

  return { privateJwk, publicKey: publicKeyOf(privateJwk) };
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

export interface TicketInput {
  privateJwk: PrivateJwk;
  /** The nonce of the request as the hub gives it. It goes into the ticket unchanged. */
  nonce: string;
  approver: string;
  nowSeconds: number;
}

/** A compact ES256 JWS of the device: the signature is the raw r and s (ieee-p1363). */
export function ticketFor(input: TicketInput): string {
  const header = { alg: "ES256", kid: deviceId(input.privateJwk) };
  const claims = {
    iss: DEVICE_ISSUER,
    aud: DEVICE_AUDIENCE,
    sub: input.approver,
    nonce: input.nonce,
    iat: input.nowSeconds,
    exp: input.nowSeconds + TICKET_LIFE_SECONDS,
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const key = createPrivateKey({ key: input.privateJwk, format: "jwk" });
  const signature = sign("sha256", Buffer.from(signingInput), { key, dsaEncoding: "ieee-p1363" });

  return `${signingInput}.${base64url(signature)}`;
}

/** Makes a key and writes its private JWK to the file, with mode 600. It refuses to overwrite a file. */
export function keygen(file: string): string[] {
  const publicFile = `${file}.pub.json`;
  for (const target of [file, publicFile])
    if (existsSync(target)) throw new ExitError(`${target} exists: it will not be overwritten`, 1);
  const pair = generateKey();
  writeFileSync(file, JSON.stringify(pair.privateJwk, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  chmodSync(file, 0o600);
  writeFileSync(publicFile, JSON.stringify(pair.publicKey, null, 2) + "\n", { mode: 0o644, flag: "wx" });
  chmodSync(publicFile, 0o644);
  const full = fingerprint(pair.publicKey);

  return [
    `public key: ${JSON.stringify(pair.publicKey)}`,
    `public key file: ${publicFile}`,
    `fingerprint: ${full}`,
    `short fingerprint: ${shortFingerprint(full)}`,
    `device id: ${deviceId(pair.publicKey)}`,
    NO_HARDWARE_NOTICE,
  ];
}

interface PendingItem {
  id: string;
  nonce: string;
}

/** An entry of `GET /sudo/requests`. A pending device change has `nodeId` "" (and is there only with authentik). */
interface RequestEntry extends PendingItem {
  nodeId: string;
}

/** An entry of `changes` in `GET /sudo/devices`, which holds every change, with or without authentik. */
interface ChangeEntry extends PendingItem {
  state: string;
}

/** The sudo request with the id: an entry with a node. A change id is no request. */
export function pickRequest(entries: RequestEntry[], id: string): PendingItem {
  const found = entries.find((entry) => entry.id === id && entry.nodeId !== "");
  if (!found) throw new ExitError(`no sudo request ${id} is pending`, 1);

  return { id: found.id, nonce: found.nonce };
}

/** The pending device change with the id. A change of another state, or an unknown one, is refused. */
export function pickChange(entries: ChangeEntry[], id: string): PendingItem {
  const found = entries.find((entry) => entry.id === id);
  if (!found) throw new ExitError(`no change ${id}`, 1);
  if (found.state !== "pending") throw new ExitError(`change ${id} is not pending (it is ${found.state})`, 1);

  return { id: found.id, nonce: found.nonce };
}

/** Reads the right list of the hub and picks the request or change in it. */
async function lookup(client: ReturnType<typeof hubClient>, route: string, id: string): Promise<PendingItem> {
  if (route === "requests")
    return pickRequest(await client.request<RequestEntry[]>("GET", "/cli/api/sudo/requests"), id);
  const overview = await client.request<{ changes: ChangeEntry[] }>("GET", "/cli/api/sudo/devices");

  return pickChange(overview.changes, id);
}

/** The hub client with the saved login of `claude-rc`. */
function openHub(hubUrl: string): ReturnType<typeof hubClient> {
  const file = credsPath();
  const creds = loadCreds(file);
  if (!creds) throw new ExitError(LOGIN_MESSAGE, 2);
  if (hubUrl.replace(/\/+$/, "") !== creds.hub)
    throw new ExitError(`the saved login is for ${creds.hub}. Run "claude-rc login --hub ${hubUrl}" first`, 1);

  return hubClient({
    creds,
    save: (saved) => {
      saveCreds(file, saved);
    },
    renew: (saved) => renew(saved),
  });
}

/** Signs the nonce of the pending request or change and posts the ticket. */
export async function approve(options: {
  keyFile: string;
  hub: string;
  id: string;
  approver: string;
  route: "requests" | "devices/changes";
}): Promise<void> {
  const { privateJwk } = loadKey(options.keyFile);
  const client = openHub(options.hub);
  const item = await lookup(client, options.route, options.id);
  const ticket = ticketFor({
    privateJwk,
    nonce: item.nonce,
    approver: options.approver,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
  await client.request("POST", `/cli/api/sudo/${options.route}/${encodeURIComponent(item.id)}/device-ticket`, {
    ticket,
  });
}

/** Reads the public members of a key file: a private JWK or the `.pub.json`. It never keeps `d`. */
export function loadPublicKey(file: string): DeviceKey {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<DeviceKey>;
  if (parsed.kty !== "EC" || parsed.crv !== "P-256" || !parsed.x || !parsed.y)
    throw new ExitError(`${file} is not a P-256 JWK (it needs kty, crv, x and y)`, 1);

  return publicKeyOf(parsed as DeviceKey);
}

/** The body of `POST /devices`. Only the four public members of the key go in. The approver is left out when not given. */
export function addBodyOf(input: { key: DeviceKey; name: string; approver?: string }) {
  const body: { name: string; approver?: string; key: DeviceKey } = {
    name: input.name,
    key: publicKeyOf(input.key),
  };
  if (input.approver) body.approver = input.approver;

  return body;
}

/** The part of the change that the hub answers with. A hub that returns no fingerprint is trusted for the id only. */
interface AddedChange {
  id: string;
  fingerprint?: string;
  shortFingerprint?: string;
}

/** Compares the fingerprint of the hub with the one of the key, and returns the lines to print. */
export function checkAdded(change: AddedChange, key: DeviceKey): string[] {
  const full = fingerprint(key);
  const short = shortFingerprint(full);
  const differs = (answer: string | undefined, expected: string) => answer !== undefined && answer !== expected;
  if (differs(change.fingerprint, full) || differs(change.shortFingerprint, short))
    throw new ExitError(
      `the fingerprint of the hub does not match the key (the key has ${short}). Do not approve change ${change.id}`,
      1,
    );

  return [
    `change: ${change.id}`,
    `short fingerprint: ${short}`,
    "next: approve the change in authentik, or run sign-change with an already trusted device",
  ];
}

/** Sends the public key to the hub as a device add, and returns the lines to print. */
export async function enroll(options: { keyFile: string; hub: string; name: string; approver?: string }) {
  const key = loadPublicKey(options.keyFile);
  const client = openHub(options.hub);
  const change = await client.request<AddedChange>(
    "POST",
    "/cli/api/sudo/devices",
    addBodyOf({ key, name: options.name, approver: options.approver }),
  );

  return checkAdded(change, key);
}

const USAGE = [
  "usage: sudo-device-sign.ts keygen <file>",
  "       sudo-device-sign.ts add --key <file> --hub <url> --name <device name> [--approver <name>]",
  "       sudo-device-sign.ts sign --key <file> --hub <url> --request <id> --approver <name>",
  "       sudo-device-sign.ts sign-change --key <file> --hub <url> --change <id> --approver <name>",
].join("\n");

function required(value: string | undefined, name: string): string {
  if (!value) throw new ExitError(`--${name} is required\n${USAGE}`, 1);

  return value;
}

/** Runs one command and returns the lines to print. */
export async function run(argv: string[]): Promise<string[]> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      key: { type: "string" },
      hub: { type: "string" },
      request: { type: "string" },
      change: { type: "string" },
      approver: { type: "string" },
      name: { type: "string" },
    },
  });
  const [command, file] = positionals;
  if (command === "keygen") return keygen(required(file, "file"));
  if (command === "add")
    return enroll({
      keyFile: required(values.key, "key"),
      hub: required(values.hub, "hub"),
      name: required(values.name, "name"),
      approver: values.approver,
    });
  if (command !== "sign" && command !== "sign-change") throw new ExitError(USAGE, 1);

  return signCommand(command === "sign-change", values);
}

/** The `sign` and `sign-change` commands: signs the request or change and posts the ticket. */
async function signCommand(
  isChange: boolean,
  values: { key?: string; hub?: string; request?: string; change?: string; approver?: string },
): Promise<string[]> {
  const id = required(isChange ? values.change : values.request, isChange ? "change" : "request");
  await approve({
    keyFile: required(values.key, "key"),
    hub: required(values.hub, "hub"),
    approver: required(values.approver, "approver"),
    id,
    route: isChange ? "devices/changes" : "requests",
  });

  return [`signed and sent a device ticket for ${id}`, NO_HARDWARE_NOTICE];
}

if (import.meta.main) {
  try {
    for (const line of await run(process.argv.slice(2))) console.log(line);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof ExitError ? error.code : 1;
  }
}
