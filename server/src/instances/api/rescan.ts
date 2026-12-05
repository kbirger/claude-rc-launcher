import type { MiddlewareHandler } from "hono";

/** Something that reads again when told. The session index and the instance feed are two. */
interface Rescannable {
  trigger(request: { scope: "all" }): void;
}

/**
 * A start, stop, pause, resume, restart or settings change moves sessions in or out of the list: scan again at once.
 * A read, and a call that failed, change nothing.
 */
export function rescanAfterWrite(index: Rescannable, feed: Rescannable | undefined): MiddlewareHandler {
  return async (context, next) => {
    await next();
    if (context.req.method === "GET" || context.res.status >= 400) return;
    index.trigger({ scope: "all" });
    feed?.trigger({ scope: "all" });
  };
}
