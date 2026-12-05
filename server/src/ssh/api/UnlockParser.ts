import type { Context, MiddlewareHandler } from "hono";
import { HttpError } from "../../shared/HttpError";
import { isObject } from "../../shared/requests";
import type { SshKeyStore, UnlockSecret } from "../hub/SshKeyStore";
import { B64URL_RE, MAX_SECRET_CHARS } from "./hubrequests";

function requireUnlockMethod(method: unknown): "prf" | "passphrase" {
  if (method !== "prf" && method !== "passphrase") throw new HttpError(400, "unlock.method is not valid");
  return method;
}

function requireUnlockSecret(secret: unknown): string {
  if (typeof secret !== "string" || !B64URL_RE.test(secret) || secret.length > MAX_SECRET_CHARS)
    throw new HttpError(400, "unlock.secret must be base64url text");
  return secret;
}

/**
 * Reads the unlock of a request body. The bytes of each unlock of a request are kept, and the `wipe` middleware zeroes
 * them when the request ends, so a secret does not stay in memory.
 */
export class UnlockParser {
  private readonly unlocks = new WeakMap<Request, Uint8Array[]>();

  constructor(private readonly keys: SshKeyStore) {}

  /** The unlock of a body: `{ method, secret }` with the secret in base64url. */
  parse(context: Context, value: unknown): UnlockSecret {
    if (!isObject(value)) throw new HttpError(400, "unlock is required");
    const method = requireUnlockMethod(value.method);
    const secret = requireUnlockSecret(value.secret);
    if (method !== this.keys.method()) throw new HttpError(400, "the unlock method is not the one of this hub");
    const decoded = Buffer.from(secret, "base64url");
    const bytes = new Uint8Array(decoded);
    decoded.fill(0);
    this.unlocks.get(context.req.raw)?.push(bytes);
    return { method, secret: bytes };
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
