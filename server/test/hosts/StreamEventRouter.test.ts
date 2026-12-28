import { describe, expect, test } from "bun:test";
import { asProcesses } from "../../src/hosts/eventPayloads";
import type { HostValue, HubTopics } from "../../src/hosts/hubTopics";
import { NodeStreamState } from "../../src/hosts/NodeStreamState";
import { StreamEventRouter } from "../../src/hosts/StreamEventRouter";
import type { InstancesPayload } from "../../src/instances";
import type { ProcessesPayload, SessionsPayload } from "../../src/sessions";
import { MessageBus } from "../../src/shared/MessageBus";
import { newNodeBus } from "../nodebus";

const node = { pid: 2, ppid: 1, name: "bun", target: "test", bytes: 5, total: 7 };
const valid = {
  instance: "0123456789ab",
  session: "s1",
  scannedAt: "2026-01-01T00:00:00.000Z",
  state: "ok",
  processes: [node],
};
const withNode = (change: object) => ({ ...valid, processes: [{ ...node, ...change }] });

describe("asProcesses", () => {
  test("copies only the known fields", () => {
    const sent = { ...withNode({ argv: ["secret"] }), type: "processes", extra: 1 };
    expect(asProcesses(sent)).toEqual(valid as ProcessesPayload);
    expect(asProcesses({ ...valid, truncated: true })?.truncated).toBe(true);
    const plain = asProcesses(withNode({ target: undefined }));
    expect(Object.keys(plain?.processes[0] ?? {})).not.toContain("target");
  });

  test("refuses a wrong type or a value out of bounds", () => {
    const bad: unknown[] = [
      null,
      "x",
      { ...valid, instance: 1 },
      { ...valid, session: "s".repeat(65) },
      { ...valid, scannedAt: undefined },
      { ...valid, state: "loading" },
      { ...valid, truncated: false },
      { ...valid, processes: {} },
      { ...valid, processes: [null] },
      { ...valid, processes: Array.from({ length: 201 }, () => node) },
      withNode({ pid: -1 }),
      withNode({ ppid: "1" }),
      withNode({ bytes: Number.POSITIVE_INFINITY }),
      withNode({ total: undefined }),
      withNode({ name: "n".repeat(257) }),
      withNode({ target: "t".repeat(257) }),
    ];
    for (const [index, value] of bad.entries()) expect([index, asProcesses(value)]).toEqual([index, undefined]);
    expect(asProcesses({ ...valid, processes: Array.from({ length: 200 }, () => node) })).toBeDefined();
  });
});

describe("StreamEventRouter", () => {
  /** A router of the host node-a that publishes on a real hub bus. The other parts of a connection do nothing. */
  function routed() {
    const bus = new MessageBus<HubTopics>();
    const all: string[] = [];
    bus.all().subscribe((message) => all.push(message.name));
    const router = new StreamEventRouter({
      host: "node-a",
      bus,
      clock: { nowMs: () => 0 },
      mirror: { onSnapshot: () => {}, onLine: () => {}, onDownloading: () => {} },
      restart: { noteSnapshot: () => {}, noteStep: () => {} },
      publish: () => {},
    } as never);

    return { bus, all, router };
  }

  test("passes a valid processes event on as node.processes and drops a bad one", () => {
    const { bus, router } = routed();
    const got: HostValue<ProcessesPayload>[] = [];
    bus.subscribe("node.processes", (value) => got.push(value));

    for (const data of ["nonsense", JSON.stringify({ ...valid, state: "x" }), JSON.stringify(valid)])
      router.handle({ event: "processes", data });
    expect(got).toEqual([{ host: "node-a", value: valid as ProcessesPayload }]);
  });

  test("a sessions event becomes node.sessions with the host", () => {
    const { bus, router } = routed();
    const seen: unknown[] = [];
    bus.subscribe("node.sessions", (value) => seen.push(value));
    const payload = { scannedAt: "t", available: true, sessions: [] };

    router.handle({ event: "sessions", data: JSON.stringify(payload) });

    expect(seen).toEqual([{ host: "node-a", value: payload }]);
  });

  test("a snapshot without an instances field becomes node.instances with value undefined", () => {
    const { bus, router } = routed();
    const seen: unknown[] = [];
    bus.subscribe("node.instances", (value) => seen.push(value));

    router.handle({ event: "snapshot", data: JSON.stringify({ version: "1.0.0", update: null }) });

    expect(seen).toEqual([{ host: "node-a", value: undefined }]);
  });

  test("a snapshot from NodeStreamState reaches the hub bus unchanged", () => {
    const nodeBus = newNodeBus();
    const state = new NodeStreamState(nodeBus);
    const sessions: SessionsPayload = { scannedAt: "t1", available: true, sessions: [] };
    const instances: InstancesPayload = { scannedAt: "t2", instances: [] };
    nodeBus.publish("sessions", sessions);
    nodeBus.publish("instances", instances);
    const { bus, router } = routed();
    const seen: Record<string, unknown> = {};
    bus.subscribe("node.sessions", (value) => (seen.sessions = value));
    bus.subscribe("node.instances", (value) => (seen.instances = value));

    router.handle({ event: "snapshot", data: JSON.stringify(state.snapshot()) });

    expect(seen).toEqual({
      sessions: { host: "node-a", value: sessions },
      instances: { host: "node-a", value: instances },
    });
    state.stop();
  });

  test("a sudo.request with all fields becomes node.sudo.request", () => {
    const { bus, router } = routed();
    const seen: unknown[] = [];
    bus.subscribe("node.sudo.request", (value) => seen.push(value));

    router.handle({ event: "sudo.request", data: JSON.stringify({ requestId: "r1", instanceId: "i1", nonce: "n1" }) });

    expect(seen).toEqual([{ host: "node-a", value: { requestId: "r1", instanceId: "i1", nonce: "n1" } }]);
  });

  test("an ssh.sign with all fields becomes node.ssh.sign, and one without flags is dropped", () => {
    const { bus, all, router } = routed();
    const seen: unknown[] = [];
    bus.subscribe("node.ssh.sign", (value) => seen.push(value));
    const sign = { signId: "s1", grantId: "g1", keyBlob: "a2V5", data: "ZGF0YQ==", flags: 0 };

    router.handle({ event: "ssh.sign", data: JSON.stringify({ ...sign, flags: undefined }) });
    expect(all).toEqual([]);
    router.handle({ event: "ssh.sign", data: JSON.stringify(sign) });

    expect(seen).toEqual([{ host: "node-a", value: sign }]);
  });

  test("an ssh.request keeps the trigger of a connection, and another trigger drops the event", () => {
    const { bus, all, router } = routed();
    const seen: unknown[] = [];
    bus.subscribe("node.ssh.request", (value) => seen.push(value));
    const request = { requestId: "r1", instanceId: "i1", targetId: "t1" };

    for (const trigger of ["session", "", 1, null])
      router.handle({ event: "ssh.request", data: JSON.stringify({ ...request, trigger }) });
    expect(all).toEqual([]);
    router.handle({ event: "ssh.request", data: JSON.stringify({ ...request, trigger: "connect" }) });

    expect(seen).toEqual([{ host: "node-a", value: { ...request, trigger: "connect" } }]);
  });

  test("an ssh.sign keeps the three texts of the binding only, and a bad binding drops the event", () => {
    const { bus, all, router } = routed();
    const seen: unknown[] = [];
    bus.subscribe("node.ssh.sign", (value) => seen.push(value));
    const sign = { signId: "s1", grantId: "g1", keyBlob: "a2V5", data: "ZGF0YQ==", flags: 0 };
    const binding = { hostKey: "aG9zdA==", sessionId: "aWQ=", signature: "c2ln" };
    const bad = [
      null,
      "text",
      [],
      { ...binding, hostKey: undefined },
      { ...binding, sessionId: 5 },
      { ...binding, signature: "x".repeat(100_001) },
    ];

    for (const value of bad) router.handle({ event: "ssh.sign", data: JSON.stringify({ ...sign, binding: value }) });
    expect(all).toEqual([]);
    router.handle({ event: "ssh.sign", data: JSON.stringify({ ...sign, binding: { ...binding, extra: 1 } }) });

    expect(seen).toEqual([{ host: "node-a", value: { ...sign, binding } }]);
  });

  test("an ssh or sudo event with an unknown name is dropped without an error", () => {
    const { all, router } = routed();

    expect(() => {
      router.handle({ event: "ssh.future", data: "{}" });
      router.handle({ event: "sudo.future", data: JSON.stringify({ requestId: "r1" }) });
    }).not.toThrow();
    expect(all).toEqual([]);
  });

  test("the result of the authentik checks comes as an event, and again in the snapshot of a later connection", () => {
    const nodeBus = newNodeBus();
    const state = new NodeStreamState(nodeBus);
    const { bus, router } = routed();
    const seen: unknown[] = [];
    bus.subscribe("node.authentik.check", (value) => seen.push(value));
    router.handle({ event: "snapshot", data: JSON.stringify(state.snapshot()) });
    expect(seen).toEqual([]);

    router.handle({ event: "authentik.check", data: JSON.stringify({ id: "c1", error: "boom" }) });
    state.hooks().onAuthentikCheck({ id: "c2" });
    router.handle({ event: "snapshot", data: JSON.stringify(state.snapshot()) });
    router.handle({ event: "snapshot", data: JSON.stringify({ version: "1", authentikCheck: { id: 3 } }) });

    expect(seen).toEqual([
      { host: "node-a", value: { id: "c1", error: "boom" } },
      { host: "node-a", value: { id: "c2" } },
    ]);
    state.hooks().onStep({ step: "downloading" });
    expect(state.snapshot().authentikCheck).toBeUndefined();
    state.stop();
  });

  test("a wrong type of an optional field drops the event", () => {
    const { all, router } = routed();

    router.handle({
      event: "ssh.request",
      data: JSON.stringify({ requestId: "r1", instanceId: "i1", targetId: "t1", minutes: "ten" }),
    });

    expect(all).toEqual([]);
  });
});
