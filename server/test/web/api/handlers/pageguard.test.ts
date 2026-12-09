import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { describe, expect, test } from "bun:test";
import { pageGuard } from "../../../../src/web/api/handlers/pageguard";

/** A login that refuses every request, so that a request it lets through is one that skipped it. */
const refuseAll: MiddlewareHandler = (context) => Promise.resolve(context.text("login", 401));

function guardedApp(): Hono {
  const app = new Hono();
  app.get("*", pageGuard(refuseAll), (context) => context.text("page"));

  return app;
}

describe("pageGuard", () => {
  test("a file of the installed app skips the login", async () => {
    const res = await guardedApp().request("/manifest.webmanifest");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("page");
  });

  test("any other page goes through the login", async () => {
    const res = await guardedApp().request("/index.html");
    expect(res.status).toBe(401);
  });
});
