import { certFingerprint, signProof } from "../auth";
import type { HubKey, ProofRequest } from "../auth";
import type { HostConfig } from "../config";
import type { SseEvent } from "../shared/ssereader";
import { PinnedHostClient } from "./PinnedHostClient";

export { HostError } from "./errors";
export type { HostFailure } from "./errors";
export { MAX_BODY_BYTES } from "./PinnedHostClient";

export interface HostClient {
  call(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    options?: { query?: Record<string, string>; json?: unknown; timeoutMs?: number },
  ): Promise<{ status: number; body: unknown; headers?: Headers }>;
  /**
   * Opens `GET <path>` as an event stream. No body timeout. Aborting `signal` ends the iteration without an error.
   * `onActivity` runs each time bytes arrive, keepalive comments included. Breaking out of the loop closes the connection. A clean server close ends the iteration silently, so the caller
   * must treat "the loop ended and the signal is not aborted" as a disconnect. A network error in the middle of the stream gives the class of the error (`unreachable` for a reset); a broken format (a size cap) gives `bad response`. The stream never logs.
   */
  stream(path: string, options?: { signal?: AbortSignal; onActivity?: () => void }): Promise<AsyncIterable<SseEvent>>;
  /**
   * `GET <path>` whose body is handed back unread: no size cap, no JSON parsing. `headerTimeoutMs` covers the response
   * headers only. Aborting `signal` aborts the request. Any status other than 401 or a redirect is returned as it is;
   * the caller owns the body and must read or cancel it. Optional so that test fakes of the interface stay valid.
   */
  download?(
    path: string,
    options?: { query?: Record<string, string>; signal?: AbortSignal; headerTimeoutMs?: number },
  ): Promise<{ status: number; headers: Headers; body: ReadableStream<Uint8Array> | null }>;
}

/** Returns the full `Authorization` header value for one exact request. */
export type Authorizer = (req: ProofRequest) => Promise<string>;

/** `Hub-Proof <jwt>` signed for the node whose certificate is `host.ca`. */
export function hubAuthorizer(key: HubKey, host: HostConfig): Authorizer {
  const aud = certFingerprint(host.ca);
  return async (req) => `Hub-Proof ${await signProof(key, req, aud)}`;
}

export function secretAuthorizer(secret: string): Authorizer {
  return () => Promise.resolve(`Bearer ${secret}`);
}

/**
 * Pinned HTTPS client for one node. Trust is exactly `host.ca` (the node's own certificate); the hostname is
 * still checked against its SAN (or `serverName`). Never disables verification.
 */
export function createHostClient(
  host: HostConfig,
  authorize: Authorizer,
  options: { fetch?: typeof fetch } = {},
): HostClient {
  return new PinnedHostClient(host, authorize, options);
}
