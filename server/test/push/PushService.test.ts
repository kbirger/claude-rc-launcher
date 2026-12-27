import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PushService } from "../../src/push/PushService";
import type {
  PushAudience,
  PushMessage,
  PushOwner,
  PushSubscriptionJson,
  PushTransport,
} from "../../src/push/PushService";
import { defined, rejection } from "../support";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "webpush-test-"));
  dirs.push(dir);
  return join(dir, "push");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sub = (num: number | string, path = "token"): PushSubscriptionJson => ({
  endpoint: `https://push.example.com/${path}/${num}`,
  keys: { p256dh: `p256dh-${num}`, auth: `auth-${num}` },
});
const message: PushMessage = { title: "SSH request", body: "node-1 wants access", url: "/access", tag: "ssh-1" };
const alice: PushOwner = { id: "alice", role: "admin" };
const admins: PushAudience = { role: "admin" };

function fake(status: number | ((sub: PushSubscriptionJson) => number) = 201) {
  const calls: { sub: PushSubscriptionJson; payload: string }[] = [];

  const transport: PushTransport = (subscription, payload) => {
    calls.push({ sub: subscription, payload });
    return Promise.resolve({ status: typeof status === "function" ? status(subscription) : status });
  };

  return { calls, transport };
}

const make = (dir: string, transport?: PushTransport, audit?: (line: string) => void) =>
  new PushService({ dir, subject: "mailto:admin@example.com", transport, audit });

const stored = (dir: string): { subscriptions?: Record<string, PushSubscriptionJson[]> } =>
  JSON.parse(readFileSync(join(dir, "subscriptions.json"), "utf8")) as never;

describe("PushService", () => {
  test("creates the VAPID pair once and reuses it", async () => {
    const dir = tempDir();
    const first = await make(dir).publicKey();
    expect(first.length).toBeGreaterThan(40);
    expect(await make(dir).publicKey()).toBe(first);
    expect(statSync(join(dir, "vapid.json")).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  test("subscribe replaces an entry with the same endpoint", async () => {
    const dir = tempDir();
    const service = make(dir);
    await service.subscribe(alice, sub(1));
    await service.subscribe(alice, { ...sub(1), keys: { p256dh: "new", auth: "new" } });
    const all = Object.values(stored(dir)).flat().flat();
    expect(JSON.stringify(all)).toContain('"new"');
    expect(JSON.stringify(all).match(/token\/1/g)?.length).toBe(1);
  });

  test("subscribe keeps at most 20 entries per user and drops the oldest", async () => {
    const dir = tempDir();
    const service = make(dir);
    for (let num = 0; num < 22; num++) await service.subscribe(alice, sub(num));
    const { calls, transport } = fake();
    await make(dir, transport).send(message, admins);
    const endpoints = calls.map((call) => call.sub.endpoint);
    expect(endpoints).toHaveLength(20);
    expect(endpoints).not.toContain(sub(0).endpoint);
    expect(endpoints).not.toContain(sub(1).endpoint);
    expect(endpoints).toContain(sub(21).endpoint);
  });

  test("subscribe rejects an endpoint that is not https", async () => {
    const service = make(tempDir());
    await rejection(service.subscribe(alice, { ...sub(1), endpoint: "http://push.example.com/x" }));
    await rejection(service.subscribe(alice, { ...sub(1), endpoint: "not a url" }));
  });

  test("unsubscribe removes only an entry of the same user", async () => {
    const dir = tempDir();
    const { calls, transport } = fake();
    const service = make(dir, transport);
    await service.subscribe(alice, sub(1));
    expect(await service.unsubscribe("bob", sub(1).endpoint)).toBe(false);
    await service.send(message, admins);
    expect(calls).toHaveLength(1);
    expect(await service.unsubscribe("alice", sub(1).endpoint)).toBe(true);
    expect(await service.unsubscribe("alice", sub(1).endpoint)).toBe(false);
    await service.send(message, admins);
    expect(calls).toHaveLength(1);
  });

  test("sendTest reaches the devices of that user only, counts the answers and forgets a dead device", async () => {
    const { calls, transport } = fake((item) => (item.endpoint.endsWith("/2") ? 410 : 201));
    const dir = tempDir();
    const service = make(dir, transport);
    await service.subscribe(alice, sub(1));
    await service.subscribe(alice, sub(2));
    await service.subscribe({ id: "bob", role: "admin" }, sub(3));
    expect(await service.sendTest("alice")).toEqual({ sent: 1, failed: 1 });
    expect(calls.map((call) => call.sub.endpoint)).toEqual([sub(1).endpoint, sub(2).endpoint]);
    expect(stored(dir).subscriptions?.alice).toHaveLength(1);
    expect(await service.sendTest("alice")).toEqual({ sent: 1, failed: 0 });
    expect(await service.sendTest("carol")).toEqual({ sent: 0, failed: 0 });
  });

  test("each test notification has its own tag and names no request", async () => {
    const { calls, transport } = fake();
    const service = make(tempDir(), transport);
    await service.subscribe(alice, sub(1));
    await service.sendTest("alice");
    await service.sendTest("alice");
    const [first, second] = calls.map((call) => JSON.parse(call.payload) as PushMessage);
    expect(first.title).toBe("Test notification");
    expect(first.grantId).toBeUndefined();
    expect(first.tag).not.toBe(second.tag);
  });

  test("sendTest counts a device that the hub cannot reach as failed", async () => {
    const service = make(tempDir(), () => Promise.reject(new Error("no route")));
    await service.subscribe(alice, sub(1));
    expect(await service.sendTest("alice")).toEqual({ sent: 0, failed: 1 });
  });

  test("send calls the transport for each entry", async () => {
    const { calls, transport } = fake();
    const service = make(tempDir(), transport);
    await service.subscribe(alice, sub(1));
    await service.subscribe({ id: "bob", role: "admin" }, sub(2));
    await service.send({ ...message, grantId: "g1", close: true }, admins);
    expect(calls.map((call) => call.sub.endpoint).sort()).toEqual([sub(1).endpoint, sub(2).endpoint]);
    expect(JSON.parse(calls[0].payload)).toEqual({ ...message, grantId: "g1", close: true });
  });

  test("send reaches only the devices whose user has the role of the audience", async () => {
    const dir = tempDir();
    const service = make(dir);
    await service.subscribe({ id: "reader", role: "read" }, sub(1));
    await service.subscribe({ id: "writer", role: "write" }, sub(2));
    await service.subscribe(alice, sub(3));

    // A new service reads the roles from the file.
    const receivers = async (audience: PushAudience) => {
      const { calls, transport } = fake();
      await make(dir, transport).send(message, audience);
      return calls.map((call) => call.sub);
    };

    // The transport gets the subscription without the role.
    expect(await receivers(admins)).toEqual([sub(3)]);
    expect(await receivers({ role: "write" })).toEqual([sub(2), sub(3)]);
    expect(await receivers({ role: "read" })).toEqual([sub(1), sub(2), sub(3)]);
  });

  test("a device that registers again after its user lost admin gets no more admin messages", async () => {
    const { calls, transport } = fake();
    const service = make(tempDir(), transport);
    await service.subscribe(alice, sub(1));
    await service.subscribe({ id: "alice", role: "read" }, sub(1));
    await service.send(message, admins);
    expect(calls).toEqual([]);
  });

  test("the entries of a version 1 file count as admin, and the next write saves version 2", async () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "subscriptions.json"),
      JSON.stringify({ version: 1, subscriptions: { alice: [sub(1), { endpoint: "no keys" }] } }),
    );
    const { calls, transport } = fake();
    const service = make(dir, transport);
    await service.send(message, admins);
    expect(calls.map((call) => call.sub)).toEqual([sub(1)]);
    await service.subscribe({ id: "reader", role: "read" }, sub(2));
    expect(JSON.parse(readFileSync(join(dir, "subscriptions.json"), "utf8"))).toEqual({
      version: 2,
      subscriptions: { alice: [{ ...sub(1), role: "admin" }], reader: [{ ...sub(2), role: "read" }] },
    });
  });

  test("a version 2 entry without a known role, and a file of an unknown version, get no messages", async () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    const { calls, transport } = fake();

    for (const version of [2, 3]) {
      const role = version === 2 ? "owner" : "admin";
      const subscriptions = { alice: [{ ...sub(1), role }, ...(version === 2 ? [sub(2)] : [])] };
      writeFileSync(join(dir, "subscriptions.json"), JSON.stringify({ version, subscriptions }));
      await make(dir, transport).send(message, { role: "read" });
    }

    expect(calls).toEqual([]);
  });

  test("send deletes an entry on 404 and 410 and keeps it on 500", async () => {
    const dir = tempDir();
    const status: Record<string, number> = { [sub(1).endpoint]: 404, [sub(2).endpoint]: 410, [sub(3).endpoint]: 500 };
    const { calls, transport } = fake((subscription) => status[subscription.endpoint] ?? 201);
    const service = make(dir, transport);
    for (const num of [1, 2, 3]) await service.subscribe(alice, sub(num));
    await service.send(message, admins);
    expect(calls).toHaveLength(3);
    calls.length = 0;
    await service.send(message, admins);
    expect(calls.map((call) => call.sub.endpoint)).toEqual([sub(3).endpoint]);
  });

  test("send does not stop when one transport call throws", async () => {
    const calls: string[] = [];

    const transport: PushTransport = (subscription) => {
      calls.push(subscription.endpoint);
      if (subscription.endpoint === sub(1).endpoint) return Promise.reject(new Error("network down"));
      return Promise.resolve({ status: 201 });
    };

    const service = make(tempDir(), transport);
    await service.subscribe(alice, sub(1));
    await service.subscribe(alice, sub(2));
    await service.send(message, admins);
    expect(calls).toHaveLength(2);
  });

  test("send logs the endpoint host only", async () => {
    const lines: string[] = [];
    const { transport } = fake();
    const service = make(tempDir(), transport, (line) => lines.push(line));
    await service.subscribe(alice, sub("secretpath", "wpush/secrettoken"));
    await service.send(message, admins);
    expect(lines.length).toBeGreaterThan(0);
    const text = lines.join("\n");
    expect(text).toContain("push.example.com");
    expect(text).not.toContain("secrettoken");
    expect(text).not.toContain("secretpath");
    expect(text).not.toContain("p256dh-secretpath");
    expect(text).not.toContain("auth-secretpath");
  });

  test("request pushes use high urgency and close pushes use normal urgency", async () => {
    const dir = tempDir();
    const urgencies: string[] = [];

    const transport: PushTransport = (_sub, payload, _vapid, options) => {
      const { close } = JSON.parse(payload) as { close?: boolean };
      urgencies.push(`${close === true ? "close" : "request"}:${options.urgency}`);
      return Promise.resolve({ status: 201 });
    };

    const service = make(dir, transport);
    await service.subscribe(alice, sub(1));
    await service.send(message, admins);
    await service.send({ ...message, body: "", close: true }, admins);
    expect(urgencies).toEqual(["request:high", "close:normal"]);
  });

  test("a corrupt vapid.json is not overwritten and rejects, then a fixed file works", async () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "vapid.json"), "{not json");
    const lines: string[] = [];
    const service = make(dir, fake().transport, (line) => lines.push(line));
    await rejection(service.publicKey());
    await service.send(message, admins);
    expect(readFileSync(join(dir, "vapid.json"), "utf8")).toBe("{not json");
    expect(lines.some((line) => line.includes("send failed"))).toBe(true);
    writeFileSync(join(dir, "vapid.json"), JSON.stringify({ version: 1, publicKey: "pub", privateKey: "priv" }));
    expect(await service.publicKey()).toBe("pub");
  });

  test("an unreadable vapid.json is not overwritten", async () => {
    if (process.getuid?.() === 0) return; // root can read any file
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "vapid.json"), "{}", { mode: 0o000 });
    chmodSync(join(dir, "vapid.json"), 0o000);
    await rejection(make(dir).publicKey());
  });

  test("an error code is logged with the error name", async () => {
    const dir = tempDir();
    const lines: string[] = [];

    const transport: PushTransport = () =>
      Promise.reject(Object.assign(new Error("secret text"), { code: "ECONNRESET" }));

    const service = make(dir, transport, (line) => lines.push(line));
    await service.subscribe(alice, sub(1));
    await service.send(message, admins);
    const line = defined(lines.find((item) => item.includes("failed=")));
    expect(line).toContain("ECONNRESET");
    expect(line).not.toContain("secret text");
  });
});
