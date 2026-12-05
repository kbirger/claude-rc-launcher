import { Hono } from "hono";
import { HOST_ID_RE } from "../../shared/hostid";
import { HttpError } from "../../shared/HttpError";
import { isObject, readObject } from "../../shared/requests";
import { keyFingerprint } from "../agentproto";
import { keyscanDefault, probeDefault } from "../node/commands";
import { ManagedKeyError, ManagedKeyInstaller } from "../node/ManagedKeyInstaller";
import { NodeGrantError, NodeGrantManager } from "../node/NodeGrantManager";
import type { GrantRequest, SignOutcome } from "../node/NodeGrantManager";
import { PendingSigns } from "../node/PendingSigns";
import type { TargetSummary } from "../node/SshBroker";
import type { SshManagedOptions, SshNodeOptions } from "../node/types";
import { DROPBEAR_OPTIONS, HOST_KEY_RE, isAccount, isSystemType, keyFileProblem } from "../TargetStore";
import type { SystemType } from "../TargetStore";

// The routes of a node for SSH grants. The node holds no private key. For each grant it runs an agent socket
// (ssh/node/GrantAgent.ts), writes an `ssh` config file and a known_hosts file, and asks the hub to sign when the SSH client
// asks for a signature. A session of an instance on this node reaches the target through that socket. The grant rules
// are in `NodeGrantManager` (ssh/node/NodeGrantManager.ts): the routes parse a request, call it and map a `NodeGrantError`.
// The broker is the other way round: the node CLI asks for access, the node tells the hub with an `ssh.request` event,
// and the hub answers through `POST /grants` (with the request id) or `POST /requests/:id/reject`.
// A node that has no SSH wiring mounts `unsupportedSshApi` instead, and its grant routes answer 501.
// The managed routes (`sshManagedApi`) are a separate router. A managed target is a machine that runs the launcher as a
// node of this hub. The hub reads the sshd host key of the node and asks the node to add a key line to the
// `authorized_keys` list of an account, so the owner needs no SSH key of their own. These routes also work on a
// Windows node. An install into another key file of a Linux target first checks that sshd reads it (ManagedKeyInstaller).

const DEFAULT_SIGN_TIMEOUT_MS = 10_000;
const KEY_BLOB_PREFIX = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519")]);
const KEY_BLOB_LEN = 51;

/** A short token: it is a part of a file name and of a socket path. */
const TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** One word without white space, control characters or a leading dash. It ends up on one line of the config file. */
const WORD_RE = /^[^\s\p{Cc}-][^\s\p{Cc}]{0,252}$/u;

function token(value: unknown, name: string): string {
  if (typeof value !== "string" || !TOKEN_RE.test(value))
    throw new HttpError(400, `${name} must be 1 to 64 letters, digits, dash or underscore`);
  return value;
}

function word(value: unknown, name: string): string {
  if (typeof value !== "string" || !WORD_RE.test(value))
    throw new HttpError(400, `${name} must be one word without spaces, control characters or a leading dash`);
  return value;
}

function portOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535)
    throw new HttpError(400, "port must be a whole number from 1 to 65535");
  return value;
}

/** The public key as the base64 of the SSH key blob of an Ed25519 key. */
function publicBlobOf(value: unknown): Uint8Array {
  const blob = typeof value === "string" ? Buffer.from(value, "base64") : Buffer.alloc(0);
  if (blob.length !== KEY_BLOB_LEN || !blob.subarray(0, KEY_BLOB_PREFIX.length).equals(KEY_BLOB_PREFIX))
    throw new HttpError(400, "publicKey must be the base64 of an ssh-ed25519 key blob");
  return new Uint8Array(blob);
}

function targetIdOf(value: unknown): string {
  if (typeof value !== "string" || !HOST_ID_RE.test(value)) throw new HttpError(400, "targetId is not valid");
  return value;
}

function endsAtOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    throw new HttpError(400, "endsAt must be a time in milliseconds");
  return value;
}

function hostKeyOf(value: unknown): string {
  if (typeof value !== "string" || !HOST_KEY_RE.test(value))
    throw new HttpError(400, "hostKey must be a key type and a base64 key on one line");
  return value;
}

function parseGrant(body: Record<string, unknown>): GrantRequest {
  const targetId = targetIdOf(body.targetId);
  const endsAt = endsAtOf(body.endsAt);
  const hostKey = hostKeyOf(body.hostKey);

  return {
    grantId: token(body.grantId, "grantId"),
    ...(body.requestId === undefined ? {} : { requestId: token(body.requestId, "requestId") }),
    instanceId: token(body.instanceId, "instanceId"),
    targetId,
    publicBlob: publicBlobOf(body.publicKey),
    address: word(body.address, "address"),
    port: portOf(body.port),
    account: word(body.account, "account"),
    hostKey,
    endsAt,
  };
}

/** The list of targets that the hub sends to the node. */
function parseTargetList(value: unknown): TargetSummary[] {
  if (!Array.isArray(value)) throw new HttpError(400, "targets must be a list");

  return value.map((item: unknown): TargetSummary => {
    if (!isObject(item) || typeof item.id !== "string" || !HOST_ID_RE.test(item.id))
      throw new HttpError(400, "a target needs a valid id");
    return { id: item.id, account: word(item.account, "account"), address: word(item.address, "address") };
  });
}

/** The answer of the hub to a sign request: the error text, else the signature in base64. */
function parseSignOutcome(body: Record<string, unknown>): SignOutcome {
  if (typeof body.error === "string") return { error: body.error };
  return { signature: typeof body.signature === "string" ? Buffer.from(body.signature, "base64") : Buffer.alloc(0) };
}

/** A host key line with its fingerprint, for the answer of `/scan` and `/hostkey`. */
function hostKeyEntry(line: string): { line: string; fingerprint: string } {
  const blob = Buffer.from(line.split(" ")[1] ?? "", "base64");
  return { line, fingerprint: keyFingerprint(new Uint8Array(blob)) };
}

/** The routes of a node that has no SSH grants (a Windows node): every route answers 501. */
export function unsupportedSshApi(): Hono {
  const app = new Hono();
  app.all("*", () => {
    throw new HttpError(501, "SSH grants are not available on this node");
  });
  return app;
}

/**
 * Runs `work` and answers a `NodeGrantError` or a `ManagedKeyError` with its status and text. Every other error is
 * thrown on unchanged: it keeps its own answer (an `HttpError`) or becomes the 500 "internal error" of `onError`.
 */
async function mapped<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof NodeGrantError || error instanceof ManagedKeyError)
      throw new HttpError(error.status, error.message);
    throw error;
  }
}

export function sshNodeApi(options: SshNodeOptions): Hono {
  const { dir, events, broker } = options;
  const keyscan = options.keyscan ?? keyscanDefault;
  const signTimeoutMs = options.signTimeoutMs ?? DEFAULT_SIGN_TIMEOUT_MS;
  const grants = new NodeGrantManager({
    dir,
    broker,
    signs: new PendingSigns(events, signTimeoutMs),
    platform: options.grantPlatform,
    probe: options.probe ?? probeDefault,
    signTimeoutMs,
    ...(options.chown ? { chown: options.chown } : {}),
  });
  const app = new Hono();

  app.get("/status", async (context) => context.json(await grants.status()));

  app.post("/grants", async (context) => {
    const request = parseGrant(await readObject(context));
    const result = await mapped(() => grants.open(request));
    return context.json({ socket: result.socket, config: result.config });
  });

  app.post("/requests/:requestId/reject", async (context) => {
    const body = await readObject(context);
    if (typeof body.reason !== "string") throw new HttpError(400, "reason must be a string");
    broker.reject(token(context.req.param("requestId"), "requestId"), body.reason);
    return context.body(null, 204);
  });

  app.put("/targets", async (context) => {
    const body = await readObject(context);
    broker.setTargets(parseTargetList(body.targets));
    return context.body(null, 204);
  });

  app.post("/grants/:id/probe", async (context) => {
    const grantId = token(context.req.param("id"), "id");
    return context.json(await mapped(() => grants.probe(grantId)));
  });

  app.delete("/grants/:id", async (context) => {
    await grants.close(token(context.req.param("id"), "id"));
    return context.body(null, 204);
  });

  app.post("/sign-result", async (context) => {
    const body = await readObject(context);
    const signId = typeof body.signId === "string" ? body.signId : "";
    const outcome = parseSignOutcome(body);
    await mapped(() => {
      grants.settleSign(signId, outcome);
    });
    return context.body(null, 204);
  });

  app.post("/reset", async (context) => {
    await grants.reset();
    return context.body(null, 204);
  });

  app.post("/scan", async (context) => {
    const body = await readObject(context);
    const lines = await keyscan(word(body.address, "address"), portOf(body.port));
    return context.json({ keys: lines.map(hostKeyEntry) });
  });

  return app;
}

const MAX_LINE = 2000;

/** True for text of one line that is not too long. */
function isShortLine(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_LINE && !/[\r\n\0]/.test(value);
}

/** True when the line starts in a form that a target of this system type takes. */
function hasLineStart(line: string, systemType: SystemType): boolean {
  const dropbear = systemType === "dropbear" && line.startsWith(`${DROPBEAR_OPTIONS} ssh-ed25519 `);
  return line.startsWith('from="') || line.startsWith("ssh-ed25519 ") || dropbear;
}

/**
 * The line of `/authorize`. An OpenSSH line starts with `from="` or `ssh-ed25519 `. The line of a `dropbear` target
 * starts with the Dropbear flags and then `ssh-ed25519 `. Only a `dropbear` target takes that form.
 */
function authorizeLine(value: unknown, systemType: SystemType): string {
  if (!isShortLine(value) || !hasLineStart(value, systemType))
    throw new HttpError(
      400,
      'line must be one line of at most 2000 characters that starts with from=", ssh-ed25519 or the Dropbear options',
    );
  return value;
}

const MAX_BLOB = 200;
const BLOB_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const ED25519_PREFIX = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519")]);

/** True for short base64 text. */
function isShortBase64(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_BLOB && BLOB_RE.test(value);
}

/** True when the decoded blob starts as an ssh-ed25519 key blob and holds more than that start. */
function hasEd25519Start(base64: string): boolean {
  const raw = Buffer.from(base64, "base64");
  return raw.length > ED25519_PREFIX.length && raw.subarray(0, ED25519_PREFIX.length).equals(ED25519_PREFIX);
}

/** The key blob of the line to remove: base64 of an ssh-ed25519 public key blob, at most 200 characters. */
function deauthorizeKey(value: unknown): string {
  if (!isShortBase64(value) || !hasEd25519Start(value))
    throw new HttpError(400, "key must be the base64 blob of an ssh-ed25519 public key of at most 200 characters");
  return value;
}

/** The optional key file of a managed request: the rule of the target store, so a path or another ssh file is a 400. */
function keyFileOf(value: unknown, systemType: SystemType): string | undefined {
  const bad = keyFileProblem(value, systemType, true);
  if (bad) throw new HttpError(400, bad);
  return value as string | undefined;
}

/**
 * The managed target routes: `GET /hostkey`, `POST /authorize` and `POST /deauthorize`. They work on every node. They
 * have no defaults: the wiring of the platform gives `runAs`, `sshdReads` and `hostKeyFile`.
 */
export function sshManagedApi(
  options: Required<Pick<SshManagedOptions, "runAs" | "sshdReads" | "hostKeyFile">> & SshManagedOptions,
): Hono {
  const installer = new ManagedKeyInstaller({
    runAs: options.runAs,
    hostKeyFile: options.hostKeyFile,
    sshdReads: options.sshdReads,
  });
  const app = new Hono();

  app.get("/hostkey", async (context) => {
    const line = await mapped(() => installer.hostKey());
    return context.json({ keys: [hostKeyEntry(line)] });
  });

  app.post("/authorize", async (context) => {
    const body = await readObject(context);
    const { account, systemType } = body;
    // The rule of the target store: the hub sends only accounts that it took, `user@domain` too.
    if (!isAccount(account)) throw new HttpError(400, "account is not valid");
    if (!isSystemType(systemType)) throw new HttpError(400, "systemType is not valid");
    const line = authorizeLine(body.line, systemType);
    const keyFile = keyFileOf(body.keyFile, systemType);

    const sshdCheck = await mapped(() =>
      installer.authorize({ account, systemType, line, ...(keyFile === undefined ? {} : { keyFile }) }),
    );
    // A hub that sent a key file gets it back, so it can tell this node from an old node that ignores the field. When
    // the node checked sshd, or could not because it is not root, the answer says so.
    if (keyFile === undefined) return context.body(null, 204);
    if (sshdCheck === "not-needed") return context.json({ keyFile });
    return context.json({ keyFile, sshdCheck });
  });

  // Removes the key line of a target. The match is by blob and comment, because `from=` can change after the install.
  app.post("/deauthorize", async (context) => {
    const body = await readObject(context);
    const { account, systemType, id } = body;
    if (!isAccount(account)) throw new HttpError(400, "account is not valid");
    if (!isSystemType(systemType)) throw new HttpError(400, "systemType is not valid");
    if (typeof id !== "string" || !HOST_ID_RE.test(id)) throw new HttpError(400, "id is not valid");
    const key = deauthorizeKey(body.key);
    const keyFile = keyFileOf(body.keyFile, systemType);

    const result = await mapped(() =>
      installer.deauthorize({ account, systemType, key, id, ...(keyFile === undefined ? {} : { keyFile }) }),
    );
    return context.json({ result });
  });

  return app;
}
