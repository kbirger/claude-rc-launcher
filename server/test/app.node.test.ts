import type { MiddlewareHandler } from "hono";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Config } from "../src/config/parse";
import { assembleNode } from "../src/dependency-injection/node";
import { NodeStreamState } from "../src/hosts/NodeStreamState";
import { NODE_LOCAL_TOPICS } from "../src/hosts/nodeTopics";
import type { Instances } from "../src/instances/types";
import { HttpError } from "../src/shared/HttpError";
import { TimersScheduler } from "../src/shared/TimersScheduler";
import { VERSION } from "../src/shared/version";
import type { UpdateReport } from "../src/updates/updater";
import { fakeTimers } from "./faketimers";
import { newNodeBus, publishNodeEvent } from "./nodebus";
import { defined } from "./support";
import { testNodeApp, testNodeInput } from "./wiring";

/** SSH requests work on the node of these tests. */
const sshUsable = () => Promise.resolve(true);

const cfg = { mode: "node", name: "pi", roots: ["/srv"] } as unknown as Config;
const ID = "0123456789ab";
const inst = { id: ID, path: "/srv/p", name: "n", state: "active", startedAt: null };
const instances = {
  list: () => Promise.resolve([inst]),
  start: () => Promise.resolve(inst),
  stop: () => Promise.resolve(),
  logs: () => Promise.resolve("log"),
  users: () => Promise.resolve({ selectable: false, default: "svc", users: [{ name: "svc" }] }),
} as unknown as Instances;

const auth: MiddlewareHandler = async (context, next) => {
  if (context.req.header("authorization") !== "Bearer ok") return context.json({ error: "unauthorized" }, 401);
  context.set("caller" as never, "secret" as never);
  await next();
  return undefined;
};

const app = () => testNodeApp({ sshUsable, cfg, instances, auth });
const ok = { authorization: "Bearer ok" };
const json = { ...ok, "content-type": "application/json" };

/** The JSON body of an answer, as a loose record. The tests check single fields. */
const bodyOf = async (response: Response) => (await response.json()) as Record<string, unknown>;

/** The first capture group of a pattern that must match. */
const capture = (pattern: RegExp, text: string) => defined(pattern.exec(text))[1];

let logged: string[] = [];
const realLog = console.log;
beforeEach(() => {
  logged = [];
  console.log = (...parts: unknown[]) => void logged.push(parts.join(" "));
});
afterEach(() => {
  console.log = realLog;
});

describe("node app", () => {
  test("/healthz is open", async () => {
    expect((await app().request("/healthz")).status).toBe(200);
  });
  test("/api/instance-settings offers the SSH setting only when SSH requests work on the node", async () => {
    const keys = async (usable: boolean) => {
      const node = testNodeApp({
        cfg: { ...cfg, claudeRcArgs: [] },
        instances,
        auth,
        sshUsable: () => Promise.resolve(usable),
      });
      const response = await node.request("/api/instance-settings", { headers: ok });
      expect(response.status).toBe(200);
      return ((await response.json()) as { settings: { key: string }[] }).settings.map((setting) => setting.key);
    };

    expect(await keys(false)).not.toContain("sshRequests");
    expect(await keys(true)).toContain("sshRequests");
  });
  test("/api/node carries the client versions of the machine", async () => {
    const clients = [{ path: "/usr/local/bin/claude-rc", version: "0.8.2" }, { path: "/root/.local/bin/claude-rc" }];
    const node = testNodeApp({ sshUsable, cfg, instances, auth, clientVersions: () => Promise.resolve(clients) });
    expect((await bodyOf(await node.request("/api/node", { headers: ok }))).clients).toEqual(clients);
  });
  test("/api/update resets the client versions after a client update and not after up-to-date", async () => {
    const run = (report: unknown) => () => Promise.resolve(report as UpdateReport);

    const call = async (report: unknown) => {
      let resets = 0;

      const clientVersions = Object.assign(() => Promise.resolve([]), {
        reset: () => {
          resets++;
        },
      });

      const node = testNodeApp({ sshUsable, cfg, instances, auth, clientVersions, update: { run: run(report) } });
      await node.request("/api/update", { method: "POST", headers: json, body: "{}" });
      return resets;
    };

    expect(await call({ status: "clients-only", from: "1", clients: [] })).toBe(1);
    expect(await call({ status: "restarting", from: "1", clients: [] })).toBe(1);
    expect(await call({ status: "failed", from: "1", clients: [{ path: "/p", status: "updated" }] })).toBe(1);
    expect(await call({ status: "up-to-date", from: "1", clients: [{ path: "/p", status: "up-to-date" }] })).toBe(0);
  });
  test("a pending client lookup does not block other requests", async () => {
    let starts = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const node = testNodeApp({
      sshUsable,
      cfg,
      instances,
      auth,
      clientVersions: async () => (starts++, await gate, [{ path: "/p", version: "1.0.0" }]),
    });
    const first = node.request("/api/node", { headers: ok });
    const second = node.request("/api/node", { headers: ok });
    expect((await node.request("/api/instances", { headers: ok })).status).toBe(200);
    release();
    expect((await bodyOf(await first)).clients).toEqual([{ path: "/p", version: "1.0.0" }]);
    expect((await bodyOf(await second)).clients).toEqual([{ path: "/p", version: "1.0.0" }]);
    expect(starts).toBe(2); // sharing one lookup is createClientVersions' job (see updates/updater.test.ts)
  });
  test("a throwing client lookup gives 200 and no clients field", async () => {
    const node = testNodeApp({
      sshUsable,
      cfg,
      instances,
      auth,
      clientVersions: () => Promise.reject(new Error("boom")),
    });
    const response = await node.request("/api/node", { headers: ok });
    const body = await bodyOf(response);
    expect([response.status, "clients" in body]).toEqual([200, false]);
  });
  test("/api routes need auth", async () => {
    for (const route of ["/api/node", "/api/instances", "/api/fs"])
      expect((await app().request(route)).status).toBe(401);
  });
  test("/api/node and instance routes work with auth", async () => {
    const node = app();
    expect(await (await node.request("/api/node", { headers: ok })).json()).toEqual({
      ok: true,
      name: "pi",
      version: VERSION,
      platform: process.platform,
      clone: false,
      clients: [],
    });
    expect(await (await node.request("/api/instances", { headers: ok })).json()).toEqual([inst]);
    expect(
      (
        await node.request("/api/instances", {
          method: "POST",
          headers: json,
          body: JSON.stringify({ path: "/srv/p" }),
        })
      ).status,
    ).toBe(201);
    expect((await node.request(`/api/instances/${ID}`, { method: "DELETE", headers: json })).status).toBe(204);
    expect(await (await node.request(`/api/instances/${ID}/logs`, { headers: ok })).json()).toEqual({ log: "log" });
  });
  test("/api/node reports the service definition when the node has one, and nothing when it has none", async () => {
    const withDef = testNodeApp({
      sshUsable,
      cfg,
      instances,
      auth,
      definition: () => ({ installed: 1, required: 2 }),
    });
    expect((await bodyOf(await withDef.request("/api/node", { headers: ok }))).definition).toEqual({
      installed: 1,
      required: 2,
    });
    const none = testNodeApp({ sshUsable, cfg, instances, auth, definition: () => undefined });
    expect("definition" in (await bodyOf(await none.request("/api/node", { headers: ok })))).toBe(false);
  });
  test("/api/users needs auth and returns the info", async () => {
    const node = app();
    expect((await node.request("/api/users")).status).toBe(401);
    expect(await (await node.request("/api/users", { headers: ok })).json()).toEqual({
      selectable: false,
      default: "svc",
      users: [{ name: "svc" }],
    });
  });
  test("no browser surface: /auth/login and / are 404", async () => {
    const node = app();
    expect((await node.request("/auth/login", { headers: ok })).status).toBe(404);
    expect((await node.request("/", { headers: ok })).status).toBe(404);
  });
  test("state-changing requests need application/json (415); Origin is ignored", async () => {
    const node = app();
    const noct = await node.request("/api/instances", { method: "POST", headers: ok, body: "{}" });
    expect(noct.status).toBe(415);
    const withOrigin = await node.request("/api/instances", {
      method: "POST",
      headers: { ...json, origin: "https://evil.example" },
      body: JSON.stringify({ path: "/srv/p" }),
    });
    expect(withOrigin.status).toBe(201);
  });
  test("a POST emits an audit line with caller, method, path and status", async () => {
    await app().request("/api/instances", { method: "POST", headers: json, body: JSON.stringify({ path: "/srv/p" }) });
    expect(logged.some((line) => line === "audit caller=secret POST /api/instances 201")).toBe(true);
  });
  test("GETs are not audited", async () => {
    await app().request("/api/instances", { headers: ok });
    expect(logged.filter((line) => line.startsWith("audit"))).toEqual([]);
  });

  describe("clone routes", () => {
    const code = "WDJB-MJHT";
    const cloner = {
      cloneStart: () => Promise.resolve({ id: "c".repeat(32), path: "/srv/x" }),
      cloneStatus: (id: string) => {
        if (id === "b".repeat(32)) return Promise.reject(new HttpError(404, "unknown clone"));
        return Promise.resolve({ state: "running" });
      },
      repos: () => Promise.resolve({ groups: [] }),
      loginStart: () => Promise.resolve({ id: "a".repeat(32), code, url: "https://github.com/login/device" }),
      loginStatus: () => Promise.resolve({ state: "pending" }),
    } as never;
    const capp = () => testNodeApp({ sshUsable, cfg, instances, auth, cloner });
    test("need the bearer proof", async () => {
      const node = capp();
      expect(
        (
          await node.request("/api/clone", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          })
        ).status,
      ).toBe(401);
      expect((await node.request("/api/github/repos")).status).toBe(401);
      expect((await node.request(`/api/clone/${"a".repeat(32)}`)).status).toBe(401);
      expect((await node.request(`/api/github/login/${"a".repeat(32)}`)).status).toBe(401);
    });
    test("work with auth, need JSON, and /node says clone: true", async () => {
      const node = capp();
      expect((await bodyOf(await node.request("/api/node", { headers: ok }))).clone).toBe(true);
      const started = await node.request("/api/clone", {
        method: "POST",
        headers: json,
        body: JSON.stringify({ repo: "o/x", parent: "/srv" }),
      });
      expect([started.status, await started.json()]).toEqual([202, { id: "c".repeat(32), path: "/srv/x" }]);
      expect(await (await node.request(`/api/clone/${"c".repeat(32)}`, { headers: ok })).json()).toEqual({
        state: "running",
      });
      const bad = await node.request("/api/clone/xyz", { headers: ok });
      expect([bad.status, await bad.json()]).toEqual([400, { error: "invalid clone id" }]);
      expect((await node.request(`/api/clone/${"b".repeat(32)}`, { headers: ok })).status).toBe(404);
      expect(
        (
          await node.request("/api/clone", {
            method: "POST",
            headers: { ...ok, "content-type": "text/plain" },
            body: "{}",
          })
        ).status,
      ).toBe(415);
      expect((await node.request("/api/github/repos", { headers: ok })).status).toBe(200);
      expect(await (await node.request(`/api/github/login/${"a".repeat(32)}`, { headers: ok })).json()).toEqual({
        state: "pending",
      });
    });
    test("each write is audited once and the audit line holds no login code", async () => {
      const node = capp();
      const response = await node.request("/api/github/login", { method: "POST", headers: json, body: "{}" });
      expect(response.status).toBe(202);
      expect((await bodyOf(response)).code).toBe(code);
      await node.request("/api/clone", {
        method: "POST",
        headers: json,
        body: JSON.stringify({ repo: "o/x", parent: "/srv" }),
      });
      await node.request("/api/github/repos", { headers: ok });
      expect(logged).toEqual([
        "audit caller=secret POST /api/github/login 202",
        "audit caller=secret POST /api/clone 202",
      ]);
      expect(logged.join("\n")).not.toContain(code);
    });
    test("without a cloner the routes are 404", async () => {
      const node = app();
      expect((await node.request("/api/github/repos", { headers: ok })).status).toBe(404);
      expect((await node.request("/api/clone", { method: "POST", headers: json, body: "{}" })).status).toBe(404);
    });
  });
});

describe("node events route", () => {
  const mk = (events?: NodeStreamState, keepaliveMs?: number) =>
    testNodeApp({
      sshUsable,
      cfg,
      instances,
      auth,
      ...(events ? { events } : {}),
      ...(keepaliveMs ? { keepaliveMs } : {}),
    });

  const readUntil = async (reader: ReadableStreamDefaultReader<Uint8Array>, pattern: RegExp) => {
    const decoder = new TextDecoder();
    let text = "";

    while (!pattern.test(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
      // The instance list of the node comes at any time. The tests of this block are about other events.
      text = text.replace(/event: instances\ndata: .*\n\n/g, "");
    }

    return text;
  };

  test("needs authorization", async () => {
    expect((await mk(new NodeStreamState(newNodeBus())).request("/api/events")).status).toBe(401);
  });

  test("is absent without events", async () => {
    expect((await mk().request("/api/events", { headers: ok })).status).toBe(404);
  });

  test("the first event is a snapshot with the version and no update", async () => {
    const response = await mk(new NodeStreamState(newNodeBus())).request("/api/events", { headers: ok });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("transfer-encoding")).toBeNull();
    expect(response.headers.get("connection")).toBeNull();
    const reader = defined(response.body).getReader();
    const text = await readUntil(reader, /\n\n/);
    expect(text.startsWith("event: snapshot\ndata: ")).toBe(true);
    expect(JSON.parse(capture(/data: (.*)/, text))).toMatchObject({ version: VERSION, update: null });
    await reader.cancel();
  });

  test("a connection in the middle of an update gets the step, then the kept lines", async () => {
    const events = new NodeStreamState(newNodeBus());
    publishNodeEvent(events.bus, { type: "step", step: "downloading", to: "9.9.9" });
    publishNodeEvent(events.bus, { type: "log", line: "one", at: "t1" });
    publishNodeEvent(events.bus, { type: "log", line: "two", at: "t2" });
    const response = await mk(events).request("/api/events", { headers: ok });
    const reader = defined(response.body).getReader();
    const text = await readUntil(reader, /"two"[^]*\n\n/);
    const received = text
      .trim()
      .split("\n\n")
      .map((block) => ({
        event: capture(/event: (.*)/, block),
        data: JSON.parse(capture(/data: (.*)/, block)) as Record<string, unknown>,
      }));
    expect(received[0].event).toBe("snapshot");
    expect(received[0].data.version).toBe(VERSION);
    expect(received[0].data.update).toMatchObject({ step: "downloading", to: "9.9.9" });
    expect(received.slice(1)).toEqual([
      { event: "log", data: { line: "one", at: "t1" } },
      { event: "log", data: { line: "two", at: "t2" } },
    ]);
    await reader.cancel();
  });

  test("a step and a log reach the connection", async () => {
    const events = new NodeStreamState(newNodeBus());
    const response = await mk(events).request("/api/events", { headers: ok });
    const reader = defined(response.body).getReader();
    await readUntil(reader, /\n\n/);
    publishNodeEvent(events.bus, { type: "step", step: "downloading", to: "1.2.3" });
    expect(await readUntil(reader, /\n\n/)).toBe(
      `event: step\ndata: ${JSON.stringify({ step: "downloading", to: "1.2.3" })}\n\n`,
    );
    publishNodeEvent(events.bus, { type: "log", line: "hello", at: "t" });
    expect(await readUntil(reader, /\n\n/)).toBe(`event: log\ndata: ${JSON.stringify({ line: "hello", at: "t" })}\n\n`);
    await reader.cancel();
  });

  test("GET /api/events writes a bus message with the topic as the event name and the value as the data", async () => {
    const bus = newNodeBus();
    const response = await mk(new NodeStreamState(bus)).request("/api/events", { headers: ok });
    const reader = defined(response.body).getReader();
    await readUntil(reader, /\n\n/);
    bus.publish("ssh.instance-off", { instanceId: "i1" });
    expect(await readUntil(reader, /\n\n/)).toContain('event: ssh.instance-off\ndata: {"instanceId":"i1"}');
    await reader.cancel();
  });

  test("a local topic never reaches /api/events", async () => {
    const bus = newNodeBus();
    const response = await mk(new NodeStreamState(bus)).request("/api/events", { headers: ok });
    const reader = defined(response.body).getReader();
    await readUntil(reader, /\n\n/);
    for (const name of NODE_LOCAL_TOPICS) bus.publish(name, {});
    bus.publish("step", { step: "downloading", to: "1.2.3" });
    expect(await readUntil(reader, /\n\n/)).toBe(
      `event: step\ndata: ${JSON.stringify({ step: "downloading", to: "1.2.3" })}\n\n`,
    );
    await reader.cancel();
  });

  test("a keepalive comment arrives on the interval", async () => {
    const response = await mk(new NodeStreamState(newNodeBus()), 20).request("/api/events", { headers: ok });
    const reader = defined(response.body).getReader();
    expect(await readUntil(reader, /: keepalive\n\n/)).toContain(": keepalive\n\n");
    await reader.cancel();
  });

  test("the ninth connection gets 429, the first eight keep working, and a closed one frees its slot", async () => {
    const events = new NodeStreamState(newNodeBus());
    const node = mk(events);
    const open: ReadableStreamDefaultReader<Uint8Array>[] = [];

    for (let connection = 0; connection < 8; connection++) {
      const response = await node.request("/api/events", { headers: ok });
      expect(response.status).toBe(200);
      const reader = defined(response.body).getReader();
      await readUntil(reader, /\n\n/);
      open.push(reader);
    }

    const ninth = await node.request("/api/events", { headers: ok });
    expect(ninth.status).toBe(429);
    publishNodeEvent(events.bus, { type: "log", line: "x", at: "t" });
    for (const reader of open) expect(await readUntil(reader, /\n\n/)).toContain("event: log");
    await open[0].cancel();
    let again: Response | undefined;

    for (let attempt = 0; attempt < 50; attempt++) {
      again = await node.request("/api/events", { headers: ok });
      if (again.status === 200) break;
      await Bun.sleep(10);
    }

    const last = defined(again);
    expect(last.status).toBe(200);
    await defined(last.body).cancel();
    for (const reader of open.slice(1)) await reader.cancel();
  });
});

describe("node sessions stream and heartbeat", () => {
  const readUntil = async (reader: ReadableStreamDefaultReader<Uint8Array>, pattern: RegExp) => {
    const decoder = new TextDecoder();
    let text = "";

    while (!pattern.test(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
      // The instance list of the node comes at any time. The tests of this block are about other events.
      text = text.replace(/event: instances\ndata: .*\n\n/g, "");
    }

    return text;
  };

  const parse = (block: string) => ({
    event: capture(/event: (.*)/, block),
    data: JSON.parse(capture(/data: (.*)/, block)) as { sessions?: unknown },
  });

  // An instance list that waits, so that the first scan ends when the test says so.
  const gated = () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));

    const gatedInstances = {
      ...instances,
      claudeHome: "/nonexistent-claude-home",
      list: () => gate.then(() => []),
    } as unknown as Instances;

    return { gatedInstances, release };
  };

  // The poll runs on a fake clock that never moves. The index reads each heartbeat from the node bus, as `active:true`.
  const fakeSource = () => {
    const calls: string[] = [];
    const events = new NodeStreamState(newNodeBus());
    events.bus.subscribe("sessions.watch", () => void calls.push("active:true"));
    const source = { events, pollScheduler: new TimersScheduler(fakeTimers()) };
    return { source, calls };
  };

  test("the snapshot holds sessions null before the first scan, then the latest list", async () => {
    const { gatedInstances, release } = gated();
    const events = new NodeStreamState(newNodeBus());
    const node = testNodeApp({
      sshUsable,
      cfg,
      instances: gatedInstances,
      auth,
      events,
      pollScheduler: fakeSource().source.pollScheduler,
    });
    const first = await node.request("/api/events", { headers: ok });
    const reader1 = defined(first.body).getReader();
    expect(parse((await readUntil(reader1, /\n\n/)).trim()).data.sessions).toBeNull();
    release();
    const later = parse(
      defined(
        (await readUntil(reader1, /event: sessions[^]*\n\n/))
          .split("\n\n")
          .find((block) => block.includes("event: sessions")),
      ),
    );
    expect(later.data).toMatchObject({ available: true, sessions: [] });
    await reader1.cancel();
    const second = await node.request("/api/events", { headers: ok });
    const reader2 = defined(second.body).getReader();
    const snap = parse((await readUntil(reader2, /\n\n/)).trim());
    expect(snap.data.sessions).toEqual(defined(events.latestSessions()));
    expect(snap.data.sessions).toMatchObject({ available: true, sessions: [] });
    await reader2.cancel();
  });

  test("a later sessions event is written as event: sessions", async () => {
    const events = new NodeStreamState(newNodeBus());
    const node = testNodeApp({
      sshUsable,
      cfg,
      instances,
      auth,
      events,
      pollScheduler: fakeSource().source.pollScheduler,
    });
    const response = await node.request("/api/events", { headers: ok });
    const reader = defined(response.body).getReader();
    await readUntil(reader, /\n\n/);
    const payload = { scannedAt: "t", available: true, sessions: [] };
    publishNodeEvent(events.bus, { type: "sessions", ...payload });
    expect(await readUntil(reader, /\n\n/)).toBe(`event: sessions\ndata: ${JSON.stringify(payload)}\n\n`);
    await reader.cancel();
  });

  test("POST /api/sessions/watch answers 204 and sets the index active", async () => {
    const { source, calls } = fakeSource();
    const node = testNodeApp({
      sshUsable,
      cfg,
      instances: { ...instances, claudeHome: "/nonexistent-claude-home" } as unknown as Instances,
      auth,
      ...source,
    });
    const response = await node.request("/api/sessions/watch", { method: "POST", headers: json, body: "{}" });
    expect(response.status).toBe(204);
    expect(calls).toContain("active:true");
  });

  test("POST /api/sessions/watch writes no audit line, and another write still does", async () => {
    const node = testNodeApp({ sshUsable, cfg, instances, auth, ...fakeSource().source });
    logged.length = 0;
    expect((await node.request("/api/sessions/watch", { method: "POST", headers: json, body: "{}" })).status).toBe(204);
    expect(logged.filter((line) => line.startsWith("audit"))).toEqual([]);
    await node.request("/api/instances", { method: "POST", headers: json, body: JSON.stringify({ path: "/srv/p" }) });
    expect(logged.filter((line) => line.startsWith("audit")).map((line) => line.replace(/ \d+$/, ""))).toEqual([
      "audit caller=secret POST /api/instances",
    ]);
  });

  test("POST /api/sessions/watch without JSON content type answers 415", async () => {
    const { source, calls } = fakeSource();
    const node = testNodeApp({ sshUsable, cfg, instances, auth, ...source });
    const response = await node.request("/api/sessions/watch", { method: "POST", headers: ok, body: "{}" });
    expect(response.status).toBe(415);
    expect(calls).not.toContain("active:true");
  });
});

describe("process watch", () => {
  const SESSION = "01234567-89ab-cdef-0123-456789abcdef";

  const watched = (answer: "ok" | "full") => {
    const beats: string[][] = [];
    const processWatches = {
      beat: (instance: string, session: string) => (beats.push([instance, session]), answer),
      stop: () => {},
    };
    const node = testNodeApp({ sshUsable, cfg, instances, auth, processWatches });
    const post = (body: string) => node.request("/api/process-watch", { method: "POST", headers: json, body });

    return { beats, post };
  };

  test("POST /api/process-watch answers 204, beats the watch and writes no audit line", async () => {
    const { beats, post } = watched("ok");
    expect((await post(JSON.stringify({ instance: ID, session: SESSION }))).status).toBe(204);
    expect(beats).toEqual([[ID, SESSION]]);
    expect(logged.filter((line) => line.startsWith("audit"))).toEqual([]);
  });

  test("a bad id or body answers 400 and beats nothing", async () => {
    const { beats, post } = watched("ok");
    const bodies = [
      "{",
      "null",
      JSON.stringify({ instance: "x", session: SESSION }),
      JSON.stringify({ instance: ID, session: "x" }),
      JSON.stringify({ instance: ID }),
      JSON.stringify({ instance: [ID], session: SESSION }),
    ];
    for (const body of bodies) expect((await post(body)).status).toBe(400);
    expect(beats).toEqual([]);
  });

  test("the node lifecycle stops the watches", () => {
    let stops = 0;
    const processWatches = {
      beat: () => "ok" as const,
      stop: () => {
        stops++;
      },
    };
    const { loaded, replace } = testNodeInput({ sshUsable, cfg, instances, auth, processWatches });
    assembleNode(loaded, replace).lifecycle.stop();
    expect(stops).toBe(1);
  });

  test("the node lifecycle stops the stream state: it no longer follows the bus", () => {
    const events = new NodeStreamState(newNodeBus());
    const { loaded, replace } = testNodeInput({ sshUsable, cfg, instances, auth, events });
    assembleNode(loaded, replace).lifecycle.stop();
    events.bus.publish("sessions", { scannedAt: "t", available: true, sessions: [] });
    expect(events.latestSessions()).toBeNull();
  });

  test("a full node answers 429", async () => {
    const { post } = watched("full");
    expect((await post(JSON.stringify({ instance: ID, session: SESSION }))).status).toBe(429);
  });
});

describe("node audit with the acting user", () => {
  const withAct = (act: unknown) =>
    testNodeApp({
      sshUsable,
      cfg,
      instances,
      auth: (context, next) => (
        context.set("caller" as never, "hub" as never),
        context.set("act" as never, act as never),
        next()
      ),
    });
  const post = (node: ReturnType<typeof withAct>) =>
    node.request("/api/instances", { method: "POST", headers: json, body: JSON.stringify({ path: "/srv/p" }) });
  test("the audit line shows the acting user and role", async () => {
    await post(withAct({ actSub: "kir", actRole: "write" }));
    expect(logged).toContain("audit caller=hub act=kir/write POST /api/instances 201");
  });
  test("a readable name from a newer hub comes first, with the stable subject after it", async () => {
    await post(withAct({ actSub: "8f1c", actName: "kir", actRole: "admin" }));
    expect(logged).toContain("audit caller=hub act=kir(8f1c)/admin POST /api/instances 201");
  });
  test("an odd name is quoted, so that it cannot add a line", async () => {
    await post(withAct({ actSub: "a\naudit caller=x", actRole: "write" }));
    expect(logged.filter((line) => line.startsWith("audit"))).toEqual([
      'audit caller=hub act="a\\naudit caller=x"/write POST /api/instances 201',
    ]);
  });
  test("a proof with no acting user adds no act field", async () => {
    await post(withAct({}));
    expect(logged).toContain("audit caller=hub POST /api/instances 201");
  });
});
