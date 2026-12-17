import { describe, expect, test } from "bun:test";
import type { UserAuthStrategy } from "../../../src/auth/user";
import type { Config } from "../../../src/config/parse";
import type { Instances } from "../../../src/instances/types";
import type { SudoService } from "../../../src/sudo/hub/SudoService";
import { testHubApp } from "../../wiring";

const cfg = {
  mode: "hub",
  name: "h",
  port: 1,
  host: "x",
  publicUrl: "https://h.example",
  roots: ["/tmp"],
  hosts: [],
  stateDir: "/tmp/sudo-hub-routes",
} as unknown as Config;
const stub = new Proxy({}, { get: () => () => Promise.resolve({}) }) as never;
const instances = { list: () => Promise.resolve([]) } as unknown as Instances;

/** Role from the header `x-role`. No header: no session, like the hub login (API 401, page redirect to the login). */
const byHeader: UserAuthStrategy = {
  middleware: async (context, next) => {
    const role = context.req.header("x-role");
    if (!role)
      return context.req.path.startsWith("/api/") || context.req.path.startsWith("/cli/api/")
        ? context.json({ error: "unauthenticated" }, 401)
        : context.redirect("/auth/login", 302);

    context.set("user" as never, { sub: "u1", name: "Ann", username: "ann", role } as never);
    await next();
    return undefined;
  },
};

interface Fake {
  callbacks: string[];
  denies: { id: string; by: string }[];
  tickets: { id: string; ticket: string }[];
}

/** The answer of the fake `deviceTicket` for each ticket. Others are ok. */
const TICKET_ERRORS: Record<string, string> = {
  "not.a.ticket": "the ticket is not a signed token",
  "other.request.ticket": "the ticket is not for this request",
  "late.ticket.x": "unknown or finished request",
  "gone.ticket.x": "the requester is gone",
  "refused.ticket.x": "the node did not take the ticket",
};

function setup(
  options: {
    result?: { ok: true } | { ok: false; error: string };
    links?: Record<string, string>;
    noAuthentik?: boolean;
  } = {},
) {
  const fake: Fake = { callbacks: [], denies: [], tickets: [] };
  const pending = [
    {
      id: "r1",
      nodeId: "n1",
      requestId: "q1",
      instanceId: "i1",
      reason: "why",
      createdAt: 1,
      expiresAt: 2,
      link: "https://auth.example/authorize?x=1",
    },
  ];
  const service = {
    listen: () => () => {},
    list: () => pending,
    requests: () => pending.map((entry) => ({ ...entry, nonce: "NONCE", deviceOnly: true })),
    open: (id: string) => {
      if (options.noAuthentik) return { status: 409, error: "authentik is not set up" };
      const link = options.links?.[id];
      return link ? { link } : { status: 404, error: "This sudo request has ended or is not ready yet." };
    },
    deviceTicket: (id: string, ticket: string) => {
      fake.tickets.push({ id, ticket });
      const error = TICKET_ERRORS[ticket];
      return Promise.resolve(error ? { ok: false, error } : { ok: true });
    },
    deny: (id: string, by: string) => {
      fake.denies.push({ id, by });
      return Promise.resolve(id === "r1");
    },
    callback: (url: URL) => {
      fake.callbacks.push(url.href);
      return Promise.resolve(options.result ?? { ok: true as const });
    },
  } as unknown as SudoService;

  const build = (withService: boolean) =>
    testHubApp({
      sshUsable: () => Promise.resolve(true),
      cfg,
      instances,
      userAuth: byHeader,
      cloner: stub,
      update: stub,
      latest: stub,
      releaseList: stub,
      updates: stub,
      history: stub,
      updateLog: stub,
      presence: { list: () => [] },
      ...(withService ? { sudo: service } : {}),
      cli: {
        issuer: "https://i",
        clientId: "c",
        auth: byHeader.middleware,
        makeClient: stub,
        enrollment: { hubKeys: [] },
      },
    });

  return { app: build(true), bare: build(false), fake };
}

const as = (role: string) => ({ headers: { "x-role": role } });
const post = (role: string) => ({ method: "POST", headers: { "x-role": role, "content-type": "application/json" } });

describe("GET /sudo/callback", () => {
  test("needs no session and redirects to Access requests with the approved code", async () => {
    const { app, fake } = setup();
    const res = await app.request("/sudo/callback?code=c&state=r1");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/access?sudo=approved");
    expect(fake.callbacks).toEqual(["http://localhost/sudo/callback?code=c&state=r1"]);
  });

  test.each([
    ["unknown or finished request", "ended"],
    ["the sign-in failed", "sign-in"],
    ["the requester is gone", "gone"],
    ["the node did not take the ticket", "no-ticket"],
  ])("the error %p gives the code %p", async (error, code) => {
    const { app } = setup({ result: { ok: false, error } });
    const res = await app.request("/sudo/callback?code=c&state=r1");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/access?sudo=${code}`);
  });

  test("a tab that the Android app opened goes back to the app with the step result only", async () => {
    const { app } = setup();
    const res = await app.request("/sudo/callback?code=c&state=r1", { headers: { cookie: "app_step=s-1" } });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("io.github.kbirger.clauderc:/step?id=s-1&result=done");
    expect(res.headers.getSetCookie().some((line) => line.startsWith("app_step=;"))).toBe(true);
  });

  test("a refused approval in the app's tab goes back to the app as failed", async () => {
    const { app } = setup({ result: { ok: false, error: "the sign-in failed" } });
    const res = await app.request("/sudo/callback?code=c&state=r1", { headers: { cookie: "app_step=s-1" } });
    expect(res.headers.get("location")).toBe("io.github.kbirger.clauderc:/step?id=s-1&result=failed");
  });

  test("never caches and sends no referrer", async () => {
    const { app } = setup();
    const res = await app.request("/sudo/callback?code=c&state=r1");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  });

  test("any other error gives the fixed code failed, never its text", async () => {
    const { app } = setup({ result: { ok: false, error: '<script>alert(1)</script> & "q"' } });
    const res = await app.request("/sudo/callback?code=c&state=r1");
    expect(res.headers.get("location")).toBe("/access?sudo=failed");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("gives the code off when the hub has no sudo service", async () => {
    const { bare } = setup();
    const res = await bare.request("/sudo/callback?code=c&state=r1");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/access?sudo=off");
  });
});

describe("GET /sudo/open/:id", () => {
  test("redirects an admin to the link", async () => {
    const { app } = setup({ links: { r1: "https://auth.example/authorize?x=1" } });
    const res = await app.request("/sudo/open/r1", as("admin"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://auth.example/authorize?x=1");
  });

  test("an unknown or not ready request gives the 404 page", async () => {
    const { app } = setup();
    const res = await app.request("/sudo/open/zz", as("admin"));
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("This sudo request has ended or is not ready yet.");
  });

  test("without a session it goes to the login, and a write user gets 403", async () => {
    const { app } = setup({ links: { r1: "https://auth.example/a" } });
    const anon = await app.request("/sudo/open/r1");
    expect(anon.status).toBe(302);
    expect(anon.headers.get("location")).toBe("/auth/login");

    for (const role of ["read", "write"]) expect((await app.request("/sudo/open/r1", as(role))).status).toBe(403);
  });

  test("a hub without authentik answers 409 with the reason", async () => {
    const { app } = setup({ noAuthentik: true });
    const res = await app.request("/sudo/open/r1", as("admin"));
    expect(res.status).toBe(409);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("authentik is not set up");
  });

  test("without a sudo service it answers 404 with the reason", async () => {
    const { bare } = setup();
    const res = await bare.request("/sudo/open/r1", as("admin"));
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("sudo approval is not set up on the hub");
  });
});

describe("/api/sudo/requests", () => {
  test("an admin lists the requests without a code verifier", async () => {
    const { app } = setup();
    const res = await app.request("/api/sudo/requests", as("admin"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>[];
    expect(body).toHaveLength(1);
    expect(body[0].id).toBe("r1");
    expect(JSON.stringify(body)).not.toContain("codeVerifier");
  });

  test("read and write users get 403 for the list and the deny", async () => {
    const { app, fake } = setup();

    for (const role of ["read", "write"]) {
      expect((await app.request("/api/sudo/requests", as(role))).status).toBe(403);
      expect((await app.request("/api/sudo/requests/r1/deny", post(role))).status).toBe(403);
    }

    expect(fake.denies).toEqual([]);
  });

  test("deny gives 204 with the caller as the actor, and 404 for an unknown id", async () => {
    const { app, fake } = setup();
    expect((await app.request("/api/sudo/requests/r1/deny", post("admin"))).status).toBe(204);
    expect(fake.denies).toEqual([{ id: "r1", by: "ann" }]);
    expect((await app.request("/api/sudo/requests/nope/deny", post("admin"))).status).toBe(404);
  });

  test("the CLI API has the same routes", async () => {
    const { app } = setup();
    expect((await app.request("/cli/api/sudo/requests", as("admin"))).status).toBe(200);
    expect((await app.request("/cli/api/sudo/requests/r1/deny", post("admin"))).status).toBe(204);
    expect((await app.request("/cli/api/sudo/requests", as("write"))).status).toBe(403);
  });

  test("without a sudo service the list is empty and the deny gives 404", async () => {
    const { bare } = setup();
    const list = await bare.request("/api/sudo/requests", as("admin"));
    expect(await list.json()).toEqual([]);
    const deny = await bare.request("/api/sudo/requests/r1/deny", post("admin"));
    expect(deny.status).toBe(404);
    expect(((await deny.json()) as { error: string }).error).toBe("sudo approval is not set up on the hub");
  });

  test("each request says whether its node takes only device tickets", async () => {
    const { app } = setup();
    const body = (await (await app.request("/api/sudo/requests", as("admin"))).json()) as Record<string, unknown>[];
    expect(body[0]?.deviceOnly).toBe(true);
    // The nonce is the request that a device signs; admins already see it inside the authentik link.
    expect(body[0]?.nonce).toBe("NONCE");
  });
});

describe("POST /api/sudo/requests/:id/device-ticket", () => {
  const send = (role: string, body: unknown, prefix = "/api") => ({
    ...post(role),
    body: JSON.stringify(body),
    url: `${prefix}/sudo/requests/r1/device-ticket`,
  });

  const call = (app: ReturnType<typeof setup>["app"], role: string, body: unknown, prefix?: string) => {
    const { url, ...init } = send(role, body, prefix);
    return app.request(url, init);
  };

  test("an admin's ticket goes to the service once and gives 204", async () => {
    const { app, fake } = setup();
    expect((await call(app, "admin", { ticket: "a.b.c" })).status).toBe(204);
    expect(fake.tickets).toEqual([{ id: "r1", ticket: "a.b.c" }]);
  });

  test("the CLI API has the route too", async () => {
    const { app } = setup();
    expect((await call(app, "admin", { ticket: "a.b.c" }, "/cli/api")).status).toBe(204);
  });

  test.each([
    ["not.a.ticket", 400, "the ticket is not a signed token"],
    ["other.request.ticket", 400, "the ticket is not for this request"],
    ["late.ticket.x", 409, "unknown or finished request"],
    ["gone.ticket.x", 410, "the requester is gone"],
    ["refused.ticket.x", 502, "the node did not take the ticket"],
  ])("the ticket %p gives %p", async (ticket, status, error) => {
    const { app } = setup();
    const res = await call(app, "admin", { ticket });
    expect(res.status).toBe(status);
    expect(((await res.json()) as { error: string }).error).toBe(error);
  });

  test("a body without a ticket string gives 400 and calls nothing", async () => {
    const { app, fake } = setup();

    for (const body of [{}, { ticket: 5 }, []]) expect((await call(app, "admin", body)).status).toBe(400);

    expect(fake.tickets).toEqual([]);
  });

  test("read and write users get 403", async () => {
    const { app, fake } = setup();

    for (const role of ["read", "write"]) expect((await call(app, role, { ticket: "a.b.c" })).status).toBe(403);

    expect(fake.tickets).toEqual([]);
  });

  test("without a sudo service it gives 404", async () => {
    const { bare } = setup();
    expect((await call(bare, "admin", { ticket: "a.b.c" })).status).toBe(404);
  });
});
