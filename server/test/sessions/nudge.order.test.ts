import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nudge } from "../../src/sessions/nudge";
import { HostPlatform } from "../../src/shared/HostPlatform";
import { defined } from "../support";

let dir: string;
let sock: string;
let srv: Server;
const uid = defined(process.getuid)();

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "nudge-order-"));
  sock = join(dir, "a.sock");
  srv = createServer();
  await new Promise<void>((resolve) => srv.listen(sock, resolve));
});
afterAll(async () => {
  srv.close();
  await rm(dir, { recursive: true, force: true });
});

const base = { home: "/h", sessionId: "s", message: "hi" };

/** Records which steps ran, in order. */
function probe(socket: string | null = sock) {
  const steps: string[] = [];
  return {
    steps,
    find: () => (steps.push("find"), Promise.resolve(socket ?? undefined)),
    send: () => (steps.push("send"), Promise.resolve()),
  };
}

describe("the order of the checks of nudge", () => {
  test("a host without procfs is refused before the root check and before find", async () => {
    const run = probe();
    const out = await nudge({
      ...base,
      host: HostPlatform.of("darwin"),
      isRoot: () => true,
      identity: { home: "/h", path: "/bin" },
      find: run.find,
      send: run.send,
    });
    expect(out).toEqual({ sent: false, reason: "unsupported" });
    expect(run.steps).toEqual([]);
  });

  test("a root node with no uid is refused before find", async () => {
    const run = probe();
    const out = await nudge({ ...base, isRoot: () => true, find: run.find, send: run.send });
    expect(out).toEqual({ sent: false, reason: "send_failed" });
    expect(run.steps).toEqual([]);
  });

  test("a uid of another user with no gid is refused after find and before any send", async () => {
    const run = probe();
    const out = await nudge({
      ...base,
      isRoot: () => false,
      identity: { home: "/h", path: "/bin", uid: uid + 1 },
      find: run.find,
      send: run.send,
    });
    expect(out).toEqual({ sent: false, reason: "send_failed" });
    expect(run.steps).toEqual(["find"]);
  });

  test("the uid of this process with no gid is allowed", async () => {
    const run = probe();
    const out = await nudge({
      ...base,
      isRoot: () => false,
      identity: { home: "/h", path: "/bin", uid },
      find: run.find,
      send: run.send,
    });
    expect(out).toEqual({ sent: true });
    expect(run.steps).toEqual(["find", "send"]);
  });

  test("a socket that is refused is not sent to, and a session that is not live is not checked", async () => {
    const refused = probe(join(dir, "missing.sock"));
    expect(await nudge({ ...base, isRoot: () => false, find: refused.find, send: refused.send })).toEqual({
      sent: false,
      reason: "socket_refused",
    });
    expect(refused.steps).toEqual(["find"]);
    const notLive = probe(null);
    expect(await nudge({ ...base, isRoot: () => false, find: notLive.find, send: notLive.send })).toEqual({
      sent: false,
      reason: "not_live",
    });
    expect(notLive.steps).toEqual(["find"]);
  });

  test("find gets the home and the session id, and send gets the socket, the line and the identity", async () => {
    const seen: unknown[] = [];
    const identity = { home: "/h", path: "/bin", uid, gid: 1 };
    const out = await nudge({
      home: "/the/home",
      sessionId: "the-session",
      message: "a message",
      isRoot: () => false,
      identity,
      find: (options) => (seen.push(options), Promise.resolve(sock)),
      send: (...args) => (seen.push(args), Promise.resolve()),
    });
    expect(out).toEqual({ sent: true });
    expect(seen).toEqual([
      { home: "/the/home", sessionId: "the-session" },
      [sock, JSON.stringify({ type: "user", message: { role: "user", content: "a message" } }), identity],
    ]);
  });

  test("a socket owned by this process is accepted when the identity has the same uid", async () => {
    const run = probe();
    const out = await nudge({
      ...base,
      isRoot: () => false,
      identity: { home: "/h", path: "/bin", uid, gid: 1 },
      find: run.find,
      send: run.send,
    });
    expect(out).toEqual({ sent: true });
  });

  test("the socket owner to check is the uid of the identity, not of this process", async () => {
    const run = probe();
    const out = await nudge({
      ...base,
      isRoot: () => false,
      identity: { home: "/h", path: "/bin", uid: uid + 5, gid: 1 },
      find: run.find,
      send: run.send,
    });
    expect(out).toEqual({ sent: false, reason: "socket_refused" });
    expect(run.steps).toEqual(["find"]);
  });
});
