import type { Context, MiddlewareHandler } from "hono";
import { HttpError } from "../../shared/HttpError";
import { isObject } from "../../shared/requests";
import type { SshKeys } from "../hub/SshKeys";
import type { UnlockSecret } from "../hub/SshKeyStore";
import { DEVICE_SECRET_LEN } from "../hub/SshVaultStore";
import { B64URL_RE, MAX_SECRET_CHARS, MAX_SLOT_ID } from "./hubrequests";

type Method = UnlockSecret["method"];

function requireUnlockMethod(method: unknown): Method {
  if (method !== "prf" && method !== "passphrase" && method !== "device")
    throw new HttpError(400, "unlock.method is not valid");
  return method;
}

function requireSecret(secret: unknown, name: string): string {
  if (typeof secret !== "string" || !B64URL_RE.test(secret) || secret.length > MAX_SECRET_CHARS)
    throw new HttpError(400, `${name} must be base64url text`);
  return secret;
}

/** The passkey of an unlock. A passphrase has none. A passkey of an older client may have none too. */
function optionalCredentialId(value: unknown, method: Method): string | undefined {
  if (value === undefined) return undefined;
  if (method !== "prf") throw new HttpError(400, "unlock.credentialId is for a passkey only");
  return requireSecret(value, "unlock.credentialId");
}

function requireSlotId(value: unknown): string {
  if (typeof value !== "string" || !B64URL_RE.test(value) || value.length > MAX_SLOT_ID)
    throw new HttpError(400, "unlock.slotId is not a slot id");
  return value;
}

/** The slot of a device unlock, which needs one. The other methods have none. */
function optionalSlotId(value: unknown, method: Method): string | undefined {
  if (method === "device") return requireSlotId(value);
  if (value !== undefined) throw new HttpError(400, "unlock.slotId is for a device only");
  return undefined;
}

/** A device secret has exactly 32 bytes. */
function needDeviceLength(method: Method, secret: Uint8Array): void {
  if (method === "device" && secret.length !== DEVICE_SECRET_LEN)
    throw new HttpError(400, `a device secret has ${DEVICE_SECRET_LEN} bytes`);
}

/** The ids that name the slot of an unlock, for the body of a parsed unlock. */
function slotNames(credentialId: string | undefined, slotId: string | undefined) {
  return { ...(credentialId === undefined ? {} : { credentialId }), ...(slotId === undefined ? {} : { slotId }) };
}

/**
 * Reads the unlock of a request body. The bytes of each unlock of a request are kept, and the `wipe` middleware zeroes
 * them when the request ends, so a secret does not stay in memory.
 */
export class UnlockParser {
  private readonly unlocks = new WeakMap<Request, Uint8Array[]>();

  constructor(private readonly keys: Pick<SshKeys, "version" | "method">) {}

  /**
   * The unlock of a body: `{ method, secret, credentialId?, slotId? }` with the secret and the passkey id in base64url.
   * A `device` unlock names its slot and has a 32 byte secret. On a hub that still uses `keys.json`, the method must be
   * the one of the hub.
   */
  parse(context: Context, value: unknown): UnlockSecret {
    if (!isObject(value)) throw new HttpError(400, "unlock is required");
    const method = requireUnlockMethod(value.method);
    const names = slotNames(optionalCredentialId(value.credentialId, method), optionalSlotId(value.slotId, method));
    if (this.keys.version() === 1 && method !== this.keys.method())
      throw new HttpError(400, "the unlock method is not the one of this hub");
    const secret = this.secret(context, value.secret, "unlock.secret");
    needDeviceLength(method, secret);
    return { method, secret, ...names };
  }

  /** The bytes of a base64url secret. They are zeroed when the request ends. */
  secret(context: Context, value: unknown, name: string): Uint8Array {
    const text = requireSecret(value, name);
    const decoded = Buffer.from(text, "base64url");
    const bytes = new Uint8Array(decoded);
    decoded.fill(0);
    this.unlocks.get(context.req.raw)?.push(bytes);
    return bytes;
  }

  readonly wipe: MiddlewareHandler = async (context, next) => {
    const list: Uint8Array[] = [];
    this.unlocks.set(context.req.raw, list);

    try {
      await next();
    } finally {
      for (const bytes of list) bytes.fill(0);
      this.unlocks.delete(context.req.raw);
    }
  };
}
