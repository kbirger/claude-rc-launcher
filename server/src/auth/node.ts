import type { Context, MiddlewareHandler } from "hono";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { actStore } from "../roles";
import type { Actor } from "../roles";
import { createProofVerifier, ProofError } from "./hubproof";
import type { ProofActor } from "./hubproof";

/** The person of a hub proof, as the store of the request holds it. A proof from an older hub has no run-as list. */
function nodeActor(act: ProofActor): Actor {
  return {
    sub: act.actSub ?? "unknown",
    role: act.actRole ?? "unknown",
    ...(act.actName ? { name: act.actName } : {}),
    ...(act.actRunAs ? { runAs: act.actRunAs } : {}),
  };
}

export interface NodeAuthSettings {
  hubKeys: string[];
  selfFingerprint: string;
  secretHashes: string[];
  now?: () => number;
}

export const hashSecret = (secret: string): string => createHash("sha256").update(secret).digest("hex");

export function generateSecret(): { secret: string; sha256: string } {
  const secret = randomBytes(32).toString("hex");
  return { secret, sha256: hashSecret(secret) };
}

const hexEqual = (left: string, right: string) => {
  const ab = Buffer.from(left, "hex");
  const bb = Buffer.from(right, "hex");
  return ab.length === bb.length && ab.length > 0 && timingSafeEqual(ab, bb);
};

const WARN_INTERVAL_MS = 10_000;

const MAX_BODY_BYTES = 1024 * 1024;

/** Reads a body stream as UTF-8 text; returns null as soon as it exceeds `max` bytes (the rest is not read). */
async function readCapped(stream: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let count = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    count += value.byteLength;

    if (count > max) {
      await reader.cancel().catch(() => {});
      return null;
    }

    chunks.push(value);
  }

  return Buffer.concat(chunks).toString("utf8");
}

const bodyTooLarge = (context: Context) => context.json({ error: "request body too large" }, 413);

/**
 * Authentication for a node. The Authorization scheme picks the check and there is no fallback:
 * `Hub-Proof <jwt>` is a hub-signed proof for this exact request; `Bearer <secret>` is a shared secret.
 */
export function nodeAuth(nodeAuthSettings: NodeAuthSettings): MiddlewareHandler {
  const deny = (context: Context) => context.json({ error: "unauthorized" }, 401);
  const verifyProof = createProofVerifier({
    keys: nodeAuthSettings.hubKeys,
    selfFingerprint: nodeAuthSettings.selfFingerprint,
    ...(nodeAuthSettings.now ? { now: nodeAuthSettings.now } : {}),
  });
  const now = nodeAuthSettings.now ?? Date.now;
  const warned = new Map<string, number>(); // message -> time of the last log line (ms)

  /** Logs why a proof was rejected, at most once per message per 10 s. Only fixed texts are logged: never the token, a claim value or a key. */
  const warn = (entry: unknown) => {
    const reason = entry instanceof ProofError ? entry.message : "invalid hub proof";
    const current = now();
    const last = warned.get(reason);
    if (last !== undefined && current - last < WARN_INTERVAL_MS) return;
    warned.set(reason, current);
    console.warn(`hub proof rejected: ${reason}`);
  };

  /** Checks a hub-signed proof for this exact request. Returns the refusal, or undefined when the proof is good. */
  const checkHubProof = async (context: Context, token: string): Promise<Response | undefined> => {
    const declared = Number(context.req.header("content-length") ?? 0);
    if (declared > MAX_BODY_BYTES) return bodyTooLarge(context);
    const body = await readCapped(context.req.raw.body, MAX_BODY_BYTES);
    if (body === null) return bodyTooLarge(context);
    (context.req.bodyCache as Record<string, unknown>).text = Promise.resolve(body); // handlers can still call c.req.text() / c.req.json()
    const url = new URL(context.req.url);
    let act: ProofActor;

    try {
      act = await verifyProof(token, { method: context.req.method, pathAndQuery: url.pathname + url.search, body });
    } catch (error) {
      warn(error);
      return deny(context);
    }

    context.set("caller" as never, "hub" as never);
    context.set("act" as never, act as never);
    return undefined;
  };

  /** Checks a shared secret. Returns the refusal, or undefined when the secret is known. */
  const checkSecret = (context: Context, token: string): Response | undefined => {
    const hash = hashSecret(token);
    let ok = false;
    for (const stored of nodeAuthSettings.secretHashes) ok = hexEqual(hash, stored) || ok; // no early exit
    if (!ok) return deny(context);
    context.set("caller" as never, "secret" as never);
    return undefined;
  };

  return async (context, next) => {
    const match = /^(Hub-Proof|Bearer) (\S+)$/.exec(context.req.header("authorization") ?? "");
    if (!match) return deny(context);
    const refusal = match[1] === "Hub-Proof" ? await checkHubProof(context, match[2]) : checkSecret(context, match[2]);
    if (refusal) return refusal;
    const act = context.get("act" as never) as ProofActor | undefined;
    // The run-as policy reads the person from the store. A shared secret names no person: only the ceiling applies.
    if (act) await actStore.run(nodeActor(act), () => next());
    else await next();
    return undefined;
  };
}
