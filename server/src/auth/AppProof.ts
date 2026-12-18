import { calculateJwkThumbprint, EmbeddedJWK, jwtVerify } from "jose";

/** The header that carries the phone's proof on each call of the app. */
export const APP_PROOF_HEADER = "app-proof";

/** The JWT type of a proof, so that no other token of the phone passes as one. */
export const APP_PROOF_TYPE = "app-proof+jwt";

const WINDOW_S = 30;
const MAX_REMEMBERED = 10_000;

/** One call that a proof must match. `url` is the hub's public address of the call, without its query. */
export interface ProofTarget {
  method: string;
  url: string;
}

/**
 * Checks the short proof that the app signs with its phone key for each call (spec 2026-12-16, decision 2): an ES256
 * JWT with the public key in its header, the method, the address, the time and a random id. A stolen session or refresh
 * token is useless without the key. The ids of the last 30 seconds are remembered, so a proof works once.
 */
export class AppProof {
  private readonly seen = new Map<string, number>();

  constructor(private readonly now: () => number) {}

  /** True when `proof` is signed by the key with thumbprint `jkt` for this call, within the window, for the first time. */
  async check(proof: string | undefined, jkt: string, target: ProofTarget): Promise<boolean> {
    if (!proof) return false;

    try {
      const { payload, protectedHeader } = await jwtVerify(proof, EmbeddedJWK, {
        algorithms: ["ES256"],
        typ: APP_PROOF_TYPE,
        maxTokenAge: `${WINDOW_S}s`,
        clockTolerance: 5,
        currentDate: new Date(this.now()),
      });
      if (!protectedHeader.jwk || (await calculateJwkThumbprint(protectedHeader.jwk)) !== jkt) return false;
      if (payload.htm !== target.method || payload.htu !== target.url) return false;
      return this.firstUse(payload.jti);
    } catch {
      return false;
    }
  }

  private firstUse(jti: unknown): boolean {
    if (typeof jti !== "string" || !jti) return false;
    const nowMs = this.now();
    for (const [id, until] of this.seen) if (until <= nowMs) this.seen.delete(id);
    if (this.seen.has(jti) || this.seen.size >= MAX_REMEMBERED) return false;
    this.seen.set(jti, nowMs + (WINDOW_S + 5) * 1000);
    return true;
  }
}
