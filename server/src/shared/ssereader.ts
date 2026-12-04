import { SseParser } from "./SseParser";
import type { SseEvent } from "./SseParser";

export { MAX_SSE_BYTES, SseProtocolError } from "./SseParser";
export type { SseEvent } from "./SseParser";

/**
 * Reads a Server-Sent Events body. Skips comment lines, joins `data:` lines with `\n`, and accepts `\n`, `\r\n`
 * and `\r` line ends. The default event name is `message`. When the caller stops iterating, the reader is
 * cancelled so the connection closes. `onActivity` runs each time bytes arrive, even when they hold only comments,
 * so a caller can tell a silent connection from a quiet one. This file has no server-only imports: the CLI may reuse it.
 */
export async function* readSse(
  body: ReadableStream<Uint8Array>,
  options: { onActivity?: () => void } = {},
): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      options.onActivity?.();
      yield* parser.feed(decoder.decode(value, { stream: true }));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
