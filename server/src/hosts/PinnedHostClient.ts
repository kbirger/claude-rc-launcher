import type { ProofRequest } from "../auth";
import type { HostConfig } from "../config";
import { INSTANCES_READ_HEADER } from "../shared/instancesread";
import { readSse, SseProtocolError } from "../shared/ssereader";
import type { SseEvent } from "../shared/ssereader";
import type { Authorizer, HostClient } from "./client";
import { HostError } from "./errors";
import type { HostFailure } from "./errors";

export const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

const TLS_CODES = new Set([
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED",
  "HOSTNAME_MISMATCH",
]);
const TLS_TEXT = /certificate|self[- ]signed|unable to verify|altname|hostname/i;

type ThrownError = { name?: string; code?: string; message?: string } | null | undefined;

function isCertificateProblem(err: ThrownError): boolean {
  const code = err?.code;
  if (code && TLS_CODES.has(code)) return true;
  return TLS_TEXT.test(`${code ?? ""} ${err?.message ?? ""}`);
}

function classify(error: unknown): "timeout" | "certificate mismatch" | "unreachable" {
  // Any value can be thrown, so it can also be null or undefined.
  const err = error as ThrownError;
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return "timeout";
  return isCertificateProblem(err) ? "certificate mismatch" : "unreachable";
}

async function readCapped(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;

    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }

    chunks.push(value);
  }

  return Buffer.concat(chunks).toString("utf8");
}

const quiet = async function* (): AsyncGenerator<SseEvent> {
  /* yields nothing */
};

const isRedirect = (status: number) => status >= 300 && status < 400;

/** The refusal that a status of the node stands for: a 401 or a redirect. `undefined` for any other status. */
function refusalOf(status: number): { reason: HostFailure; detail?: string } | undefined {
  if (status === 401) return { reason: "rejected our credentials" };
  if (isRedirect(status)) return { reason: "bad response", detail: `redirect ${status}` };
  return undefined;
}

/** The body text and the headers of a JSON call. The proof of the caller is made over this same body text. */
function jsonRequest(method: string, json: unknown): { body: string | undefined; headers: Record<string, string> } {
  const body = json === undefined ? undefined : JSON.stringify(json);
  const headers: Record<string, string> = { accept: "application/json" };
  if (json !== undefined || method !== "GET") headers["content-type"] = "application/json";
  return { body, headers };
}

const pathAndQueryOf = (url: URL) => url.pathname + url.search;

function urlWithQuery(base: string, path: string, query: Record<string, string> | undefined): URL {
  const url = new URL(path, base);
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
  return url;
}

/** Passes an abort of `signal` on to `control`. Returns the function that removes the link. */
function linkAbort(signal: AbortSignal | undefined, control: AbortController): () => void {
  const onAbort = () => {
    control.abort(signal?.reason);
  };

  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  return () => {
    signal?.removeEventListener("abort", onAbort);
  };
}

/**
 * Pinned HTTPS client for one node. Trust is exactly `host.ca` (the node's own certificate); the hostname is
 * still checked against its SAN (or `serverName`). Never disables verification.
 */
export class PinnedHostClient implements HostClient {
  private readonly doFetch: typeof fetch;

  constructor(
    private readonly host: HostConfig,
    private readonly authorize: Authorizer,
    options: { fetch?: typeof fetch } = {},
  ) {
    this.doFetch = options.fetch ?? fetch;
  }

  async call(
    method: Parameters<HostClient["call"]>[0],
    path: string,
    opts: NonNullable<Parameters<HostClient["call"]>[2]> = {},
  ): ReturnType<HostClient["call"]> {
    const url = urlWithQuery(this.host.url, path, opts.query);
    const { body, headers } = jsonRequest(method, opts.json);
    headers.authorization = await this.authorizeOrFail({ method, pathAndQuery: pathAndQueryOf(url), body: body ?? "" });
    const res = await this.fetchOrFail(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    const refusal = refusalOf(res.status);
    if (refusal) return this.fail(refusal.reason, refusal.detail);
    return this.parseBody(res, await this.readBody(res));
  }

  async download(
    path: string,
    opts: NonNullable<Parameters<NonNullable<HostClient["download"]>>[1]> = {},
  ): ReturnType<NonNullable<HostClient["download"]>> {
    const url = urlWithQuery(this.host.url, path, opts.query);
    // identity: the bytes and Content-Length stay as the node sent them, with no decoding on the way.
    const headers: Record<string, string> = { "accept-encoding": "identity" };
    headers.authorization = await this.authorizeOrFail({ method: "GET", pathAndQuery: pathAndQueryOf(url), body: "" });
    const control = new AbortController();
    const unlink = linkAbort(opts.signal, control);
    // Raw timer: a one-shot time limit of this call, cleared when the call ends. No poll, so no stop().
    const timer = setTimeout(() => {
      control.abort(new DOMException("header timeout", "TimeoutError"));
    }, opts.headerTimeoutMs ?? DEFAULT_TIMEOUT_MS);
    let res: Response;

    try {
      res = await this.pinnedFetch(url, { method: "GET", headers, signal: control.signal });
    } catch (error) {
      unlink();
      return this.failDownload(error, opts.signal);
    } finally {
      clearTimeout(timer);
    }

    const refusal = refusalOf(res.status);

    if (refusal) {
      unlink();
      void res.body?.cancel().catch(() => {});
      return this.fail(refusal.reason, refusal.detail);
    }

    return { status: res.status, headers: res.headers, body: res.body };
  }

  async stream(
    path: string,
    opts: NonNullable<Parameters<HostClient["stream"]>[1]> = {},
  ): ReturnType<HostClient["stream"]> {
    const url = new URL(path, this.host.url);
    if (opts.signal?.aborted) return quiet();
    const authorization = await this.authorizeStream(url, opts.signal);
    if (authorization === undefined) return quiet();
    const res = await this.fetchStream(url, authorization, opts.signal);
    if (res === undefined) return quiet();
    return this.events(this.checkStreamResponse(res), opts);
  }

  private fail(reason: HostFailure, detail?: unknown): never {
    if (detail !== undefined)
      console.error(`host ${this.host.id}: ${reason}:`, detail instanceof Error ? detail.message : detail);
    throw new HostError(this.host.id, reason);
  }

  /** The caller went away: not a node failure, so nothing is logged. */
  private failDownload(error: unknown, signal: AbortSignal | undefined): never {
    if (signal?.aborted) throw new HostError(this.host.id, classify(error));
    return this.fail(classify(error), error);
  }

  private async authorizeOrFail(request: ProofRequest): Promise<string> {
    try {
      return await this.authorize(request);
    } catch (error) {
      return this.fail("rejected our credentials", error);
    }
  }

  /** The `Authorization` value, or `undefined` when the caller aborted. A refusal gives `rejected our credentials`. */
  private async authorizeStream(url: URL, signal: AbortSignal | undefined): Promise<string | undefined> {
    try {
      return await this.authorize({ method: "GET", pathAndQuery: pathAndQueryOf(url), body: "" });
    } catch (_entry) {
      if (signal?.aborted) return undefined;
      return this.fail("rejected our credentials");
    }
  }

  private pinnedFetch(url: URL, init: RequestInit): Promise<Response> {
    const { host } = this;
    const tls = { ca: host.ca, ...(host.serverName ? { serverName: host.serverName } : {}) };
    return this.doFetch(url, { ...init, redirect: "manual", tls } as RequestInit);
  }

  private async fetchOrFail(url: URL, init: RequestInit): Promise<Response> {
    try {
      return await this.pinnedFetch(url, init);
    } catch (error) {
      return this.fail(classify(error), error);
    }
  }

  /** The response, or `undefined` when the caller aborted. */
  private async fetchStream(
    url: URL,
    authorization: string,
    signal: AbortSignal | undefined,
  ): Promise<Response | undefined> {
    try {
      return await this.pinnedFetch(url, {
        method: "GET",
        headers: { accept: "text/event-stream", authorization },
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) return undefined;
      return this.fail(classify(error)); // no detail: the hub logs a change of state once, not each failed try
    }
  }

  /** The body of an event stream response. Anything else is a failure. */
  private checkStreamResponse(res: Response): ReadableStream<Uint8Array> {
    const drop = () => void res.body?.cancel().catch(() => {});

    if (res.status === 401) {
      drop();
      return this.fail("rejected our credentials");
    }

    const media = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();

    if (res.status !== 200 || media !== "text/event-stream" || !res.body) {
      drop();
      return this.fail("bad response");
    }

    return res.body;
  }

  private async *events(
    body: ReadableStream<Uint8Array>,
    opts: { signal?: AbortSignal; onActivity?: () => void },
  ): AsyncGenerator<SseEvent> {
    try {
      yield* readSse(body, opts.onActivity ? { onActivity: opts.onActivity } : {});
    } catch (error) {
      if (opts.signal?.aborted) return;
      // A read error (reset, network) is a drop of the connection; only a broken format is a bad response.
      this.fail(error instanceof SseProtocolError ? "bad response" : classify(error));
    }
  }

  private async readBody(res: Response): Promise<string> {
    let text: string | null;

    try {
      text = await readCapped(res);
    } catch (error) {
      return this.fail(classify(error) === "timeout" ? "timeout" : "bad response", error);
    }

    if (text === null) return this.fail("bad response", "response too large");
    return text;
  }

  private parseBody(res: Response, text: string): Awaited<ReturnType<HostClient["call"]>> {
    if (res.status === 204) return { status: 204, body: null };
    if (text === "") return this.fail("bad response", "empty body");

    try {
      // The headers come back only with the read time of the instance list, the one header that the hub passes on.
      const headers = res.headers.has(INSTANCES_READ_HEADER) ? { headers: res.headers } : {};
      return { status: res.status, body: JSON.parse(text), ...headers };
    } catch {
      return this.fail("bad response", "non-JSON body");
    }
  }
}
