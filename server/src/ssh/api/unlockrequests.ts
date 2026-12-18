import type { Context } from "hono";
import { HttpError } from "../../shared/HttpError";
import { isObject } from "../../shared/requests";
import type { SeedProof } from "../hub/SshKeyStore";
import type { NewSlot, UnlockSlotType } from "../hub/SshVaultStore";
import { isStoreKey } from "../hub/storekeys";
import { B64URL_RE, MAX_SECRET_CHARS, MAX_SLOT_ID, recoveryCode } from "./hubrequests";
import type { UnlockParser } from "./UnlockParser";

// The parsers of the bodies of the unlock slot routes. Every secret goes through `UnlockParser.secret`, so it is
// zeroed when the request ends.

const MAX_KEYS = 400;

/** The body of `POST /unlock/slots/begin`: `{ type, name }`. */
export function parseSlotBegin(body: Record<string, unknown>): { type: UnlockSlotType; name: string } {
  const { type, name } = body;
  if (type !== "prf" && type !== "passphrase" && type !== "device")
    throw new HttpError(400, "type must be prf, passphrase or device");
  if (typeof name !== "string") throw new HttpError(400, "name is required");
  return { type, name };
}

/** The name of a phone that asks to join the vault, in `{name, secret}`. The vault store checks its length. */
export function phoneName(body: Record<string, unknown>): string {
  if (typeof body.name !== "string") throw new HttpError(400, "name is required");
  return body.name;
}

function slotId(value: unknown): string {
  if (typeof value !== "string" || !B64URL_RE.test(value) || value.length > MAX_SLOT_ID)
    throw new HttpError(400, "id is not a slot id");
  return value;
}

function credentialIdOf(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !B64URL_RE.test(value) || value.length > MAX_SECRET_CHARS)
    throw new HttpError(400, "credentialId must be base64url text");
  return value;
}

/** A new slot of a body: `{ id, secret, credentialId? }`, as `POST /unlock/slots/begin` gave the id. */
export function parseNewSlot(context: Context, body: Record<string, unknown>, parser: UnlockParser): NewSlot {
  const id = slotId(body.id);
  const credentialId = credentialIdOf(body.credentialId);
  const secret = parser.secret(context, body.secret, "secret");
  return { id, secret, ...(credentialId === undefined ? {} : { credentialId }) };
}

/** The PRF output of each key of `keys.json`, by store key. */
function parseSecrets(context: Context, value: unknown, parser: UnlockParser): Map<string, Uint8Array> {
  if (!isObject(value)) throw new HttpError(400, "secrets must be an object");
  const entries = Object.entries(value);
  if (entries.length > MAX_KEYS) throw new HttpError(400, "secrets has too many keys");

  return new Map(
    entries.map(([id, secret]) => {
      if (!isStoreKey(id)) throw new HttpError(400, "secrets names a key that is not valid");
      return [id, parser.secret(context, secret, "secrets")];
    }),
  );
}

/** What opens `keys.json` for the migration: `code`, `passphrase` or `secrets`, exactly one. */
export function parseSeedProof(context: Context, body: Record<string, unknown>, parser: UnlockParser): SeedProof {
  const given = ["code", "passphrase", "secrets"].filter((name) => body[name] !== undefined);
  if (given.length !== 1) throw new HttpError(400, "give one of code, passphrase or secrets");
  if (body.code !== undefined) return { code: recoveryCode(body) };
  if (body.passphrase !== undefined) return { passphrase: parser.secret(context, body.passphrase, "passphrase") };
  return { secrets: parseSecrets(context, body.secrets, parser) };
}
