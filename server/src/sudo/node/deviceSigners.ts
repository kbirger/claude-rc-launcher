import { createPublicKey } from "node:crypto";
import { deviceId, fingerprint, publicKeyOf } from "../devicekey";
import type { DeviceKey } from "../devicekey";
import { ElevateError } from "./errors";

// The device signers that the owner pins at install time. A device is a phone (or another device) whose public key
// signs a sudo ticket. The key comes from a file that holds a public JWK. A private key is never read or written.

/** One `--device-key` of the install, with the flags that belong to it. */
export interface DeviceInstallInput {
  /** A file that holds the public key as a JWK. */
  keyFile: string;
  /** The full fingerprint that the owner expects. Without it, `--interactive` asks. */
  fingerprint?: string;
  name?: string;
  approver?: string;
}

/** A device as elevate.json holds it. */
export interface PinnedDevice {
  kid: string;
  name: string;
  approver: string;
  key: DeviceKey;
  addedAt: number;
  changedAt: number;
}

/** What the install needs of the screen. The same shape as `ElevateUi`. */
export interface DeviceUi {
  out(line: string): void;
  ask?(question: string): Promise<string>;
}

/** A device read from its file, before the owner confirmed it. */
interface ReadDevice {
  input: DeviceInstallInput;
  key: DeviceKey;
  fingerprint: string;
  kid: string;
  name: string;
}

const NAME_RE = /^[^\p{Cc}]{1,64}$/u;
const APPROVER_RE = /^[\w.@+-]{1,150}$/;
const FINGERPRINT_RE = /^[0-9a-f]{64}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A P-256 coordinate: base64url without padding, and exactly 32 bytes. */
function isCoordinate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === 32 && bytes.toString("base64url") === value;
}

/** Checks the names and approvers of the flags. Nothing is read before this passes. */
export function requireDeviceValues(devices: DeviceInstallInput[]): void {
  for (const device of devices) requireDevice(device);
}

function requireDevice(device: DeviceInstallInput): void {
  requireMatch(device.name, NAME_RE, "name", "use 1 to 64 characters without control characters");
  requireMatch(
    device.approver,
    APPROVER_RE,
    "approver",
    "use letters, digits and . _ @ + - only, up to 150 characters",
  );
  requireMatch(device.fingerprint?.trim().toLowerCase(), FINGERPRINT_RE, "fingerprint", "use 64 hex digits");
}

/** A value that is given must match its pattern. */
function requireMatch(value: string | undefined, pattern: RegExp, label: string, rule: string): void {
  if (value !== undefined && !pattern.test(value)) {
    throw new ElevateError(`the device ${label} ${JSON.stringify(value)} is not valid: ${rule}`);
  }
}

/** The members of a JWK that the key file must hold: an EC key on P-256, without a private member. */
function requirePublicP256(parsed: unknown, file: string): Record<string, unknown> {
  if (!isRecord(parsed)) throw new ElevateError(`the device key file ${file} must hold one JWK`);
  if ("d" in parsed)
    throw new ElevateError(`the device key file ${file} holds a private key. Pass the public key only`);

  if (parsed.kty !== "EC" || parsed.crv !== "P-256") {
    throw new ElevateError(`the device key in ${file} must be an EC public key on P-256`);
  }

  return parsed;
}

/** The public key of a parsed file. A private member, another curve or a point off the curve is an error. */
function publicKeyOfJwk(parsed: unknown, file: string): DeviceKey {
  const jwk = requirePublicP256(parsed, file);

  if (!isCoordinate(jwk.x) || !isCoordinate(jwk.y)) {
    throw new ElevateError(`the x or y value of the device key in ${file} is not a base64url number of 32 bytes`);
  }

  // eslint-disable-next-line id-length -- x and y are the member names of an EC JWK
  const key = publicKeyOf({ crv: "P-256", kty: "EC", x: jwk.x, y: jwk.y });

  try {
    createPublicKey({ key, format: "jwk" });
  } catch {
    throw new ElevateError(`the device key in ${file} is not on the P-256 curve`);
  }

  return key;
}

/** Reads the file of one device and gives its public key. */
async function readDeviceKey(
  readFile: (path: string) => Promise<Uint8Array | undefined>,
  file: string,
): Promise<DeviceKey> {
  const data = await readFile(file);
  if (data === undefined) throw new ElevateError(`cannot read the device key file ${file}`);
  let parsed: unknown;

  try {
    parsed = JSON.parse(new TextDecoder().decode(data));
  } catch (error) {
    throw new ElevateError(`the device key file ${file} is not JSON: ${(error as Error).message}`);
  }

  return publicKeyOfJwk(parsed, file);
}

/** The device counts only with its full fingerprint from the flag, or a yes of the person. */
async function confirmDevice(device: ReadDevice, interactive: boolean | undefined, ui: DeviceUi): Promise<void> {
  ui.out(`device ${device.name} fingerprint: ${device.fingerprint}`);
  const given = device.input.fingerprint?.trim().toLowerCase();

  if (given !== undefined) {
    if (given === device.fingerprint) return;

    throw new ElevateError(
      `the fingerprint ${device.fingerprint} of the device ${device.name} does not match ${given}. Nothing was changed.`,
    );
  }

  if (!interactive || !ui.ask) {
    throw new ElevateError(`confirm the device ${device.name}: pass --device-fingerprint or --interactive`);
  }

  const answer = (await ui.ask(`Is this the fingerprint of the device ${device.name}? [y/N] `)).trim();
  if (answer.toLowerCase() !== "y")
    throw new ElevateError(`the device ${device.name} was not confirmed. Nothing was changed.`);
}

/** The approver of a device: its flag, else the only authentik approver, else the device name. */
function approverOf(device: ReadDevice, authentikApprovers: string[]): string {
  if (device.input.approver !== undefined) return device.input.approver;
  const only = authentikApprovers.length === 1 ? authentikApprovers.at(0) : undefined;
  return only ?? device.name;
}

/** Reads each device, refuses a key that appears twice and asks for each confirmation, in the order of the flags. */
export async function pinDevices(
  inputs: DeviceInstallInput[],
  context: {
    readFile: (path: string) => Promise<Uint8Array | undefined>;
    authentikApprovers: string[];
    interactive: boolean | undefined;
    nowSeconds: number;
    ui: DeviceUi;
  },
): Promise<PinnedDevice[]> {
  const read: ReadDevice[] = [];

  for (const input of inputs) {
    const key = await readDeviceKey(context.readFile, input.keyFile);
    const kid = deviceId(key);
    if (read.some((device) => device.kid === kid)) throw new ElevateError(`the device key ${kid} was given twice`);
    read.push({ input, key, fingerprint: fingerprint(key), kid, name: input.name ?? kid });
  }

  for (const device of read) await confirmDevice(device, context.interactive, context.ui);

  return read.map((device) => ({
    kid: device.kid,
    name: device.name,
    approver: approverOf(device, context.authentikApprovers),
    key: device.key,
    addedAt: context.nowSeconds,
    changedAt: context.nowSeconds,
  }));
}

/** A removed device that the file remembers, so a late older add of it does not bring it back. */
export interface RemovedDevice {
  kid: string;
  at: number;
}

/** The device state that a reinstall keeps: the devices of the file, and its `removed` list. */
export interface DeviceState {
  devices: PinnedDevice[];
  removed: RemovedDevice[];
}

const isText = (value: unknown): value is string => typeof value === "string";
/** A time in seconds: a whole number that is not negative. */
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

const allText = (...values: unknown[]): boolean => values.every(isText);

/** The device of an existing file, or `undefined` when its shape is wrong. */
function existingDevice(value: unknown): PinnedDevice | undefined {
  if (!isRecord(value)) return undefined;
  const { kid, name, approver, addedAt, changedAt } = value;
  const key = existingKey(value.key);
  if (!key || !isCount(addedAt) || !isCount(changedAt)) return undefined;
  if (!allText(kid, name, approver) || kid !== deviceId(key)) return undefined;
  return { kid: kid, name: name as string, approver: approver as string, key, addedAt, changedAt };
}

/** The key of an existing device, checked like the key of a flag: P-256, 32-byte coordinates, on the curve. */
function existingKey(value: unknown): DeviceKey | undefined {
  try {
    return publicKeyOfJwk(value, "the file");
  } catch {
    return undefined;
  }
}

/** The removed marker of an existing file, or `undefined` when its shape is wrong. */
function existingRemoved(value: unknown): RemovedDevice | undefined {
  if (!isRecord(value) || !isText(value.kid) || !isCount(value.at)) return undefined;
  return { kid: value.kid, at: value.at };
}

/** Reads each item of a list with `read`. Another shape in the list is an error. */
function readList<T>(list: unknown, read: (value: unknown) => T | undefined, path: string): T[] {
  if (list === undefined) return [];
  const items = Array.isArray(list) ? list.map(read) : [undefined];
  if (items.some((item) => item === undefined))
    throw new ElevateError(unreadable(path, "a device list has a wrong shape"));
  return items as T[];
}

const unreadable = (path: string, why: string): string =>
  `${path} exists and cannot be read: ${why}. Nothing was changed.`;

/**
 * The state of a reinstall (ruling R26). The devices and the `removed` list of an existing elevate.json stay. A device
 * of the flags is added, and one with the kid of an existing device replaces it: the new name and approver count, the
 * old `addedAt` stays and `changedAt` is the install time. A file that cannot be read stops the install.
 */
/** The warning of a reinstall without the authentik values over a file that had authentik. */
export const AUTHENTIK_DROPPED = "warning: authentik is removed from this node; pass the authentik flags to keep it";

/**
 * The warning line when the file that is there has the authentik signer (an issuer) and the install gives no authentik
 * values, so the new file drops authentik; otherwise undefined. A file that cannot be read gives no warning: the
 * device merge reports it.
 */
export function authentikDropWarning(existing: Uint8Array | undefined, authentikGiven: boolean): string | undefined {
  if (existing === undefined || authentikGiven) return undefined;

  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(existing));

    return isRecord(parsed) && typeof parsed.issuer === "string" && parsed.issuer !== ""
      ? AUTHENTIK_DROPPED
      : undefined;
  } catch {
    return undefined;
  }
}

export function mergeDeviceState(
  existing: Uint8Array | undefined,
  added: PinnedDevice[],
  context: { path: string; nowSeconds: number; out: (line: string) => void },
): DeviceState {
  if (existing === undefined) return { devices: added, removed: [] };
  let parsed: unknown;

  try {
    parsed = JSON.parse(new TextDecoder().decode(existing));
  } catch (error) {
    throw new ElevateError(unreadable(context.path, (error as Error).message));
  }

  if (!isRecord(parsed)) throw new ElevateError(unreadable(context.path, "it is not a JSON object"));
  const kept = readList(parsed.devices, existingDevice, context.path);

  if (new Set(kept.map((device) => device.kid)).size !== kept.length) {
    throw new ElevateError(unreadable(context.path, "two devices have the same kid"));
  }

  // A device of the flags is not removed any more: its marker goes, as the helper does when it adds a device.
  const removed = readList(parsed.removed, existingRemoved, context.path).filter(
    (mark) => !added.some((item) => item.kid === mark.kid),
  );
  const devices = kept.map((device) => replacement(device, added, context.nowSeconds) ?? device);

  for (const device of kept) context.out(`keeping device ${device.name} ${device.kid}`);
  for (const device of added.filter((item) => !kept.some((old) => old.kid === item.kid))) devices.push(device);
  return { devices, removed };
}

/** The device of the flags with the kid of `old`, with the old `addedAt` and the install time as `changedAt`. */
function replacement(old: PinnedDevice, added: PinnedDevice[], nowSeconds: number): PinnedDevice | undefined {
  const device = added.find((item) => item.kid === old.kid);
  return device && { ...device, addedAt: old.addedAt, changedAt: nowSeconds };
}
