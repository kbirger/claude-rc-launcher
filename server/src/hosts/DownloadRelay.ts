import { downloadHeaders, lastSegment } from "../shared/disposition";
import { HostError } from "./client";
import type { HostClient } from "./client";

/** The most of an error body the hub reads from a node that refuses a download. */
const MAX_ERROR_BODY = 64 * 1024;

/** What the hub answers to a download: a JSON error, or the bytes with headers that the hub built. */
export type DownloadAnswer =
  | { kind: "json"; status: number; body: unknown }
  | { kind: "bytes"; headers: Headers; body: ReadableStream<Uint8Array> | null };

export interface DownloadRequest {
  /** The path of the node route. */
  path: string;
  /** The file, by `path` or by `abs`. */
  query: { path: string } | { abs: string };
  signal: AbortSignal;
  headerTimeoutMs: number;
}

/** Reads at most `max` bytes of a small body and cancels the rest. */
async function readSmall(body: ReadableStream<Uint8Array> | null, max: number): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;

    if (total > max) {
      await reader.cancel().catch(() => {});
      break;
    }

    chunks.push(value);
  }

  return Buffer.concat(chunks).toString("utf8");
}

/** Passes the download of a session file from a node on to the browser. A node never chooses how the browser treats the bytes. */
export class DownloadRelay {
  async relay(client: HostClient, host: string, request: DownloadRequest): Promise<DownloadAnswer> {
    if (!client.download)
      return { kind: "json", status: 501, body: { error: "downloads are not available for this host" } };

    try {
      const download = await client.download(request.path, {
        query: request.query,
        signal: request.signal,
        headerTimeoutMs: request.headerTimeoutMs,
      });
      if (download.status !== 200) return await this.refusal(download, host);
      return { kind: "bytes", headers: this.headersFor(download.headers, request.query), body: download.body };
    } catch (error) {
      if (error instanceof HostError) return { kind: "json", status: 502, body: { error: error.message, host } };
      throw error;
    }
  }

  /** The answer for a node that did not send the file. Only an error status passes. */
  private async refusal(download: { status: number; body: ReadableStream<Uint8Array> | null }, host: string) {
    const text = await readSmall(download.body, MAX_ERROR_BODY);
    // Only an error status passes; a 204 or a 3xx from the node is not an answer the browser can use.
    if (download.status < 400 || download.status > 599)
      return { kind: "json" as const, status: 502, body: { error: "bad response", host } };
    return { kind: "json" as const, status: download.status, body: this.errorBody(text) };
  }

  private errorBody(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      return { error: "download failed" };
    }
  }

  // Every header but the length is built here.
  private headersFor(nodeHeaders: Headers, query: DownloadRequest["query"]): Headers {
    const named = "abs" in query ? query.abs : query.path;
    const length = nodeHeaders.get("content-length");
    return downloadHeaders(lastSegment(named), length !== null && /^\d+$/.test(length) ? length : undefined);
  }
}
