import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { describe, expect, test } from "bun:test";
import { onError } from "../../../src/app";
import { pushApi } from "../../../src/push/api/subscriptions";
import { PushValidationError } from "../../../src/push/PushService";
import type { PushOwner, PushService, PushSubscriptionJson } from "../../../src/push/PushService";
import { requiredRole } from "../../../src/roles";

const good = (endpoint = "https://push.example.com/a"): PushSubscriptionJson => ({
  endpoint,
  keys: { p256dh: "p", auth: "a" },
});

function setup() {
  const stored: [string, PushSubscriptionJson][] = [];
  const owners: PushOwner[] = [];
  const failure: { error?: Error } = {};
  const lines: string[] = [];
  const push = {
    publicKey: () => Promise.resolve("PUBKEY"),
    subscribe: (owner: PushOwner, sub: PushSubscriptionJson) => {
      if (failure.error) return Promise.reject(failure.error);
      if (!sub.endpoint.startsWith("https:"))
        return Promise.reject(new PushValidationError("the push endpoint must use https"));
      stored.push([owner.id, sub]);
      owners.push(owner);
      return Promise.resolve();
    },
    unsubscribe: (user: string, endpoint: string) =>
      Promise.resolve(stored.some(([owner, item]) => owner === user && item.endpoint === endpoint)),
    sendTest: (user: string) =>
      failure.error
        ? Promise.reject(failure.error)
        : Promise.resolve({ sent: stored.filter(([owner]) => owner === user).length, failed: 0 }),
  } as unknown as PushService;

  const as: MiddlewareHandler = async (context, next) => {
    // An empty header is a login with no role.
    const role = context.req.header("x-role");
    const user = { username: context.req.header("x-user") ?? "ann", ...(role ? { role } : {}) };
    context.set("user" as never, user as never);
    await next();
  };

  const app = new Hono();
  app.use("*", as);
  app.route(
    "/push",
    pushApi({
      push,
      user: (context) => (context.get("user" as never) as { username: string }).username,
      audit: (line) => lines.push(line),
    }),
  );
  app.onError(onError);
  const call = (method: string, path: string, body?: unknown, ...[user = "ann", role = "admin"]: string[]) =>
    app.request(`/push${path}`, {
      method,
      headers: { "content-type": "application/json", "x-user": user, "x-role": role },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { call, stored, owners, lines, failure };
}

describe("push api", () => {
  test("GET /key returns the public key", async () => {
    const { call } = setup();
    const response = await call("GET", "/key");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ key: "PUBKEY" });
  });

  test("POST /subscribe stores for the caller and answers 204", async () => {
    const { call, stored, lines } = setup();
    expect((await call("POST", "/subscribe", good())).status).toBe(204);
    expect(stored).toEqual([["ann", good()]]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("push POST /push/subscribe 204");
    expect(lines[0]).not.toContain("push.example.com");
  });

  test("POST /subscribe answers 400 for a body without keys or with an http endpoint", async () => {
    const { call, stored } = setup();
    expect((await call("POST", "/subscribe", { endpoint: "https://push.example.com/a" })).status).toBe(400);
    expect((await call("POST", "/subscribe", { endpoint: "https://x/a", keys: { p256dh: "p" } })).status).toBe(400);
    expect((await call("POST", "/subscribe", good("http://push.example.com/a"))).status).toBe(400);
    expect((await call("POST", "/subscribe", [])).status).toBe(400);
    expect(stored).toEqual([]);
  });

  test("a store failure answers 500 with a fixed text and no raw message", async () => {
    const { call, failure } = setup();
    failure.error = new Error("EACCES: /var/lib/secret/path");
    const response = await call("POST", "/subscribe", good());
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).toContain("the subscription could not be saved");
    expect(text).not.toContain("EACCES");
  });

  test("POST /unsubscribe answers 204 for an own endpoint and 404 for one of another user", async () => {
    const { call } = setup();
    await call("POST", "/subscribe", good());
    expect((await call("POST", "/unsubscribe", { endpoint: good().endpoint }, "bob")).status).toBe(404);
    expect((await call("POST", "/unsubscribe", { endpoint: good().endpoint })).status).toBe(204);
    expect((await call("POST", "/unsubscribe", {})).status).toBe(400);
  });

  test("POST /subscribe stores the role of the login, and read for a login without one", async () => {
    const { call, owners } = setup();
    await call("POST", "/subscribe", good(), "ann", "write");
    await call("POST", "/subscribe", good(), "bob", "");
    expect(owners).toEqual([
      { id: "ann", role: "write" },
      { id: "bob", role: "read" },
    ]);
  });

  test("POST /subscribe answers 400 for a field that is too long or not plain text", async () => {
    const { call, stored } = setup();
    const long = good(`https://push.example.com/${"a".repeat(2048)}`);
    const longKey = { ...good(), keys: { p256dh: "p".repeat(257), auth: "a" } };
    const control = { ...good(), keys: { p256dh: "p", auth: "a\u0000" } };
    for (const body of [long, longKey, control]) expect((await call("POST", "/subscribe", body)).status).toBe(400);
    expect(stored).toEqual([]);
  });

  test("POST /test sends for the caller only and answers with the counts", async () => {
    const { call, lines } = setup();
    await call("POST", "/subscribe", good());
    const response = await call("POST", "/test");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sent: 1, failed: 0 });
    expect(lines.at(-1)).toContain("push POST /push/test 200");
    expect(await (await call("POST", "/test", undefined, "bob")).json()).toEqual({ sent: 0, failed: 0 });
  });

  test("POST /test answers 500 with a fixed text when the hub cannot send", async () => {
    const { call, failure } = setup();
    failure.error = new Error("EACCES: /var/lib/secret/path");
    const response = await call("POST", "/test");
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("EACCES");
  });

  test("only an admin can send a test: a user picks the endpoint that the hub calls", () => {
    expect(requiredRole("POST", "/push/test")).toBe("admin");
  });

  test("the roles table lets every user read the key and register devices", () => {
    expect(requiredRole("GET", "/push/key")).toBe("read");
    expect(requiredRole("POST", "/push/subscribe")).toBe("read");
    expect(requiredRole("POST", "/push/unsubscribe")).toBe("read");
  });
});
