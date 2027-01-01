import { appShell } from "../../shared/appshell";
import type { AppShell } from "../../shared/appshell";

// Passkey helper for the SSH unlock. The hub wraps the target keys with a secret that only the owner's passkey can
// produce: the WebAuthn PRF extension turns a salt into 32 stable bytes. The browser sends those bytes to the hub as
// the unlock. Credential ids, salts and secrets cross this module as base64url strings without padding.

/** A message for the UI. It never holds the secret. */
export class UnlockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnlockError";
  }
}

/** The message of the failure that says the passkey itself has no PRF secret. */
export const PRF_MISSING = "This passkey does not return a PRF secret";

export function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

type PrfResults = { enabled?: boolean; results?: { first?: ArrayBuffer } };

function prfOf(credential: PublicKeyCredential): PrfResults | undefined {
  return (credential.getClientExtensionResults() as { prf?: PrfResults }).prf;
}

/** What a new passkey says about PRF. */
function prfSupport(credential: PublicKeyCredential): { prf: boolean; proved: boolean } {
  const extension = prfOf(credential);
  const proved = (extension?.results?.first?.byteLength ?? 0) > 0;
  return { prf: proved || extension?.enabled === true, proved };
}

// The messages for a new passkey inside the app shell, where the web view has no passkeys (spec 2026-12-16,
// decision 6). The phone approves with its own key instead.
/** Inside the app, on a phone that has joined the vault. */
export const PASSKEY_IN_APP_JOINED =
  "This phone already approves SSH sign-ins with its own built-in key, so you don't need a passkey here. To add a passkey for a browser, open SSH access in Chrome.";
/** Inside the app, on a phone that has not joined yet. */
export const PASSKEY_IN_APP_NOT_JOINED =
  "In the app, this phone approves SSH sign-ins with its own built-in key instead of a passkey. Set it up on the This phone page. To add a passkey for a browser, open SSH access in Chrome.";

/** The passkey message of the app shell [shell], by whether this phone has joined. */
export async function passkeyInAppMessage(shell: Pick<AppShell, "phone">): Promise<string> {
  const joined = await shell
    .phone()
    .then((phone) => phone?.joined === true)
    .catch(() => false);
  return joined ? PASSKEY_IN_APP_JOINED : PASSKEY_IN_APP_NOT_JOINED;
}

/** Inside the app, for a step that needs a passkey that exists: an unlock, or a check of the passkey. */
export const PASSKEY_USE_IN_APP =
  "Passkeys do not work inside the app. To use your passkey, open SSH access in Chrome.";

/** The passkeys of the browser. `inApp` gives the message for the app shell, where there are none. */
async function credentials(
  inApp: (shell: AppShell) => string | Promise<string> = () => PASSKEY_USE_IN_APP,
): Promise<CredentialsContainer> {
  const shell = appShell();
  if (shell) throw new UnlockError(await inApp(shell));

  if (!globalThis.isSecureContext || !globalThis.navigator?.credentials) {
    throw new UnlockError("This browser cannot use passkeys here");
  }

  return navigator.credentials;
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length));
}

function mapPromptError(error: unknown): unknown {
  if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError")) {
    return new UnlockError("The passkey prompt was cancelled");
  }

  return error;
}

/** Runs one passkey prompt. A cancel becomes an UnlockError, and so does an empty answer. */
async function prompt(run: () => Promise<Credential | null>): Promise<PublicKeyCredential> {
  let answer: Credential | null;

  try {
    answer = await run();
  } catch (error) {
    throw mapPromptError(error);
  }

  if (!answer) throw new UnlockError("The passkey prompt was cancelled");
  return answer as PublicKeyCredential;
}

/** The PRF output of an answer, or undefined. A result of zero bytes is no secret either. */
function prfSecret(credential: PublicKeyCredential): string | undefined {
  const first = prfOf(credential)?.results?.first;
  return first && first.byteLength > 0 ? toBase64Url(first) : undefined;
}

function creationOptions(rpId: string, salt: string | undefined): CredentialCreationOptions {
  return {
    publicKey: {
      rp: { name: "claude-rc", id: rpId },
      user: { id: randomBytes(16), name: "claude-rc", displayName: "claude-rc" },
      challenge: randomBytes(32),
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      extensions: {
        prf: { eval: { first: salt ? fromBase64Url(salt) : randomBytes(32) } },
      } as AuthenticationExtensionsClientInputs,
    },
  };
}

/**
 * Makes a passkey for the hub and says whether it supports PRF. `proved` is true when the creation answer already
 * carries a secret, so no second prompt is needed. With `salt` (the salt of a new unlock slot), a proved answer also
 * holds `secret`, the PRF output for that salt. Without it, the salt is a throw-away and no secret is returned.
 */
export async function registerPasskey(options: {
  rpId?: string;
  salt?: string;
}): Promise<{ credentialId: string; prf: boolean; proved: boolean; secret?: string }> {
  const container = await credentials(passkeyInAppMessage);
  const request = creationOptions(options.rpId ?? location.hostname, options.salt);
  const credential = await prompt(() => container.create(request));
  const support = prfSupport(credential);
  const secret = options.salt ? prfSecret(credential) : undefined;
  return { credentialId: toBase64Url(credential.rawId), ...support, ...(secret ? { secret } : {}) };
}

/** Asks the passkey for the PRF secret of `salt`. The same salt always gives the same 32 bytes. */
export async function unlockWithPasskey(credentialId: string, salt: string): Promise<string> {
  const container = await credentials();
  let got: Credential | null;

  try {
    got = await container.get({
      publicKey: {
        rpId: location.hostname,
        challenge: randomBytes(32),
        allowCredentials: [{ type: "public-key", id: fromBase64Url(credentialId) }],
        userVerification: "required",
        extensions: { prf: { eval: { first: fromBase64Url(salt) } } } as AuthenticationExtensionsClientInputs,
      },
    });
  } catch (error) {
    throw mapPromptError(error);
  }

  const secret = got ? prfSecret(got as PublicKeyCredential) : undefined;
  if (!secret) throw new UnlockError(PRF_MISSING);
  return secret;
}

/** A passkey slot as the unlock needs it: the passkey and the salt of its slot. */
export type PasskeySlot = { credentialId: string; salt: string };

function anyPasskeyOptions(slots: PasskeySlot[]): CredentialRequestOptions {
  const evalByCredential = Object.fromEntries(
    slots.map((slot) => [slot.credentialId, { first: fromBase64Url(slot.salt) }]),
  );
  return {
    publicKey: {
      rpId: location.hostname,
      challenge: randomBytes(32),
      allowCredentials: slots.map((slot) => ({ type: "public-key" as const, id: fromBase64Url(slot.credentialId) })),
      userVerification: "required",
      extensions: { prf: { evalByCredential } } as AuthenticationExtensionsClientInputs,
    },
  };
}

/**
 * One tap with any passkey of `slots`: the browser offers them all, and the salt of each one goes in
 * `evalByCredential`. Returns the passkey that answered and its secret. A browser that ignores `evalByCredential`
 * answers without a result: then a second tap asks that passkey alone with its own salt.
 */
export async function unlockWithAnyPasskey(slots: PasskeySlot[]): Promise<{ credentialId: string; secret: string }> {
  if (slots.length === 0) throw new UnlockError("The hub has no passkey on record");
  const container = await credentials();
  const credential = await prompt(() => container.get(anyPasskeyOptions(slots)));
  const credentialId = toBase64Url(credential.rawId);
  const slot = slots.find((entry) => entry.credentialId === credentialId);
  if (!slot) throw new UnlockError("This passkey is not one of the unlock methods of the hub");
  return { credentialId, secret: prfSecret(credential) ?? (await unlockWithPasskey(credentialId, slot.salt)) };
}
