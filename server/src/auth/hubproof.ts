import {
  SignJWT,
  decodeProtectedHeader,
  exportJWK,
  exportPKCS8,
  generateKeyPair,
  importJWK,
  importPKCS8,
  jwtVerify,
} from "jose";
import type { JWTPayload } from "jose";
import { X509Certificate, createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { actStore, RUN_AS_MAX } from "../roles";

export interface HubKey {
  privateKey: CryptoKey;
  publicKey: string;
  kid: string;
}
export interface ProofRequest {
  method: string;
  pathAndQuery: string;
  body: string;
}
/** Who the hub acted for. A proof from a hub that does not send them gives an empty object. */
export interface ProofActor {
  actSub?: string;
  actRole?: string;
  /** A readable name of the person, for log lines only. */
  actName?: string;
  /** The accounts that the person may run sessions as. Missing: the hub gave no list. */
  actRunAs?: string[];
}
const ACT_MAX = 128;

export class ProofError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProofError";
  }
}

const KEY_FILE = "hub-key.pem";
const ISSUER = "claude-rc-hub";
const PROOF_TTL_S = 30;
const MAX_LIFETIME_S = 60;
const CLOCK_TOLERANCE_S = 5;

const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

function describeKey(privateKey: CryptoKey, publicKey: string): Promise<HubKey> {
  const raw = Buffer.from(publicKey, "base64url");
  if (raw.length !== 32) return Promise.reject(new Error("hub key is not an Ed25519 key"));
  return Promise.resolve({ privateKey, publicKey: publicKey, kid: sha256Hex(raw).slice(0, 16) });
}

/** The key of a file that exists. The file is only read: a damaged file is an error and stays as it is. */
async function loadHubKey(file: string): Promise<HubKey> {
  let pem: string;

  try {
    pem = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`cannot read hub key ${file}: ${(error as Error).message}`, { cause: error });
  }

  try {
    const privateKey = await importPKCS8(pem, "EdDSA", { extractable: true });
    const jwk = await exportJWK(privateKey);
    if (jwk.crv !== "Ed25519" || !jwk.x) throw new Error("not an Ed25519 key");
    return await describeKey(privateKey, jwk.x);
  } catch (error) {
    throw new Error(
      `cannot parse ${file}. If the file is empty or damaged, delete it and restart the hub, then update the hub key on every node (see "Rotating the hub key" in docs/multi-host.md).`,
      { cause: error },
    );
  }
}

/** Makes a new key and writes it to a file that must not exist yet, with mode 0600. */
async function createHubKey(dir: string, file: string): Promise<HubKey> {
  const { privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const pem = await exportPKCS8(privateKey);
  mkdirSync(dir, { recursive: true });

  try {
    writeFileSync(file, pem, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(`another process is creating ${file}; retry`, { cause: error });
    throw error;
  }

  chmodSync(file, 0o600);
  const jwk = await exportJWK(privateKey);
  if (!jwk.x) throw new Error("the exported hub key has no public part");

  return describeKey(privateKey, jwk.x);
}

/**
 * Loads the hub's Ed25519 signing key from `<dir>/hub-key.pem`, creating it (mode 0600) on first use.
 * A file that exists but cannot be read or parsed is an error: it is never replaced, because a new key
 * would silently lock the hub out of every node.
 */
export async function loadOrCreateHubKey(dir: string): Promise<HubKey> {
  const file = path.join(dir, KEY_FILE);
  return existsSync(file) ? loadHubKey(file) : createHubKey(dir, file);
}

/** `sha256:<hex>` of the DER form of a PEM certificate. */
export function certFingerprint(pem: string): string {
  return `sha256:${sha256Hex(new X509Certificate(pem).raw)}`;
}

/** Signs a short-lived proof that the hub makes this exact request to the node whose certificate is `aud`. */
export async function signProof(
  key: HubKey,
  req: ProofRequest,
  aud: string,
  options: { now?: () => number; jti?: () => string } = {},
): Promise<string> {
  const iat = Math.floor((options.now ?? Date.now)() / 1000);
  // The user and the role of the request in progress. The node watchers and other work with no user act as `system`.
  const act = actStore.getStore() ?? { sub: "system", role: "system" };
  return new SignJWT({
    htm: req.method,
    htu: req.pathAndQuery,
    bh: sha256Hex(req.body),
    jti: (options.jti ?? crypto.randomUUID.bind(crypto))(),
    act_sub: act.sub.slice(0, ACT_MAX),
    act_role: act.role.slice(0, ACT_MAX),
    ...(act.name ? { act_name: act.name.slice(0, ACT_MAX) } : {}),
    ...(act.runAs ? { act_run_as: act.runAs.slice(0, RUN_AS_MAX) } : {}),
  })
    .setProtectedHeader({ alg: "EdDSA", kid: key.kid })
    .setIssuer(ISSUER)
    .setAudience(aud)
    .setIssuedAt(iat)
    .setExpirationTime(iat + PROOF_TTL_S)
    .sign(key.privateKey);
}

/** Verifies proofs against trusted hub public keys (base64url, 32 bytes). A `jti` is accepted once. */
export function createProofVerifier(options: {
  keys: string[];
  selfFingerprint: string;
  now?: () => number;
}): (jwt: string, req: ProofRequest) => Promise<ProofActor> {
  const now = options.now ?? Date.now;
  const byKid = new Map<string, Promise<CryptoKey>>();

  for (const key of options.keys) {
    const kid = sha256Hex(Buffer.from(key, "base64url")).slice(0, 16);
    // eslint-disable-next-line id-length -- "x" is the public key member name that the JWK standard (RFC 8037) defines
    byKid.set(kid, importJWK({ kty: "OKP", crv: "Ed25519", x: key }, "EdDSA"));
  }

  const acceptOnce = createReplayGuard();

  return async (jwt, req) => {
    const entry = await verifySignedClaims(jwt, byKid, now);
    const nowSeconds = Math.floor(now() / 1000);
    checkAddressing(entry, options.selfFingerprint);
    const exp = checkLifetime(entry, nowSeconds);
    checkRequestBinding(entry, req);
    acceptOnce(requireJti(entry), exp, nowSeconds);
    return actorOf(entry);
  };
}

// The explicit return type lets TypeScript see that a call never returns, so the checks narrow the claims.
function failProof(reason: string, cause?: unknown): never {
  throw new ProofError(`invalid hub proof: ${reason}`, { cause });
}

/** Finds the trusted key that signed the token and checks the signature and the time claims. */
async function verifySignedClaims(jwt: string, byKid: Map<string, Promise<CryptoKey>>, now: () => number) {
  let kid: string | undefined;

  try {
    kid = decodeProtectedHeader(jwt).kid;
  } catch (error) {
    return failProof("malformed token", error);
  }

  const key = kid ? byKid.get(kid) : undefined;
  if (!key) return failProof("unknown key");

  try {
    const { payload } = await jwtVerify(jwt, await key, {
      algorithms: ["EdDSA"],
      currentDate: new Date(now()),
      clockTolerance: CLOCK_TOLERANCE_S,
      requiredClaims: ["exp", "iat"],
    });
    return payload;
  } catch (error) {
    return failProof((error as Error).message, error);
  }
}

function checkAddressing(entry: JWTPayload, selfFingerprint: string): void {
  if (entry.iss !== ISSUER) failProof("wrong issuer");
  if (entry.aud !== selfFingerprint) failProof("wrong audience");
}

/** Checks the lifetime of the proof against the clock. Returns the expiry in seconds. */
function checkLifetime(entry: JWTPayload, nowSeconds: number): number {
  const { exp, iat } = entry;
  if (exp === undefined || iat === undefined) return failProof("missing time claims");
  if (exp - iat > MAX_LIFETIME_S) failProof("lifetime too long");
  if (iat > nowSeconds + CLOCK_TOLERANCE_S) failProof("issued in the future");
  return exp;
}

function checkRequestBinding(entry: JWTPayload, req: ProofRequest): void {
  if (entry.htm !== req.method) failProof("method mismatch");
  if (entry.htu !== req.pathAndQuery) failProof("path mismatch");
  if (entry.bh !== sha256Hex(req.body)) failProof("body mismatch");
}

function requireJti(entry: JWTPayload): string {
  const { jti } = entry;
  if (typeof jti !== "string" || !jti) return failProof("missing jti");
  return jti;
}

/** Remembers each `jti` until it expires. A second use of the same `jti` is refused. */
function createReplayGuard(): (jti: string, exp: number, nowSeconds: number) => void {
  const seen = new Map<string, number>(); // jti -> exp (seconds)

  return (jti, exp, nowSeconds) => {
    for (const [oldJti, oldExp] of seen) if (oldExp + CLOCK_TOLERANCE_S < nowSeconds) seen.delete(oldJti);
    if (seen.has(jti)) failProof("replayed");
    seen.set(jti, exp);
  };
}

function actorOf(entry: JWTPayload): ProofActor {
  const str = (value: unknown) => (typeof value === "string" && value ? value.slice(0, ACT_MAX) : undefined);
  const actSub = str(entry.act_sub);
  const actRole = str(entry.act_role);
  const actName = str(entry.act_name);
  const actRunAs = runAsOf(entry.act_run_as);
  return {
    ...(actSub ? { actSub } : {}),
    ...(actRole ? { actRole } : {}),
    ...(actName ? { actName } : {}),
    ...(actRunAs ? { actRunAs } : {}),
  };
}

/**
 * The run-as list of a proof. The hub signed it, so a malformed value is a hub bug: it counts as an empty list, which
 * allows only the service user, never as a missing one, which would allow the whole ceiling.
 */
function runAsOf(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string").slice(0, RUN_AS_MAX);
}
