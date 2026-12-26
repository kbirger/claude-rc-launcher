import { beforeEach, describe, expect, test } from "bun:test";
import type { NodeEvent } from "../../../src/hosts/NodeStreamState";
import type { NodeBus } from "../../../src/hosts/nodeTopics";
import { SshBroker } from "../../../src/ssh/node/SshBroker";
import type { AccessResult, TargetSummary } from "../../../src/ssh/node/SshBroker";
import { newNodeBus, onNodeEvent } from "../../nodebus";
import { rejection, rejectsWith } from "../../support";

const PAIR = { instanceId: "inst1", targetId: "web1" };
const ACCESS: AccessResult = { socket: "/s", config: "/c", endsAt: 5 };

let events: NodeBus;
let seen: Extract<NodeEvent, { type: "ssh.request" }>[];
let broker: SshBroker;

beforeEach(() => {
  events = newNodeBus();
  seen = [];
  onNodeEvent(events, (event) => {
    if (event.type === "ssh.request") seen.push(event);
  });
  broker = new SshBroker({ events });
});

describe("SshBroker.connect", () => {
  test("two logins for one pair publish one event, and one approval serves both", async () => {
    const logins = [broker.connect(PAIR), broker.connect(PAIR)];
    const [{ requestId }] = seen;

    expect(seen).toEqual([{ type: "ssh.request", requestId, ...PAIR, trigger: "connect" }]);
    expect(broker.isWaiting(requestId)).toBe(true);
    expect(broker.activateConnect(requestId)).toBe(true);
    await Promise.all(logins);
    expect(broker.isWaiting(requestId)).toBe(false);
    expect(broker.activateConnect(requestId)).toBe(false);
  });

  test("another instance and another target get their own request", async () => {
    const first = broker.connect(PAIR);
    const others = [
      broker.connect({ ...PAIR, instanceId: "inst2" }),
      broker.connect({ ...PAIR, targetId: "web2" }),
    ].map(rejection);

    expect(new Set(seen.map(({ requestId }) => requestId)).size).toBe(3);
    broker.activateConnect(seen[0].requestId);
    await first;
    broker.reject(seen[1].requestId, "not now");
    broker.reject(seen[2].requestId, "no");
    expect((await Promise.all(others)).map(({ message }) => message)).toEqual(["not now", "no"]);
  });

  test("a deny fails every login that waits, and the next login asks again", async () => {
    const logins = [rejection(broker.connect(PAIR)), rejection(broker.connect(PAIR))];
    broker.reject(seen[0].requestId, "denied");
    expect((await Promise.all(logins)).map(({ message }) => message)).toEqual(["denied", "denied"]);

    const next = broker.connect(PAIR);
    expect(seen).toHaveLength(2);
    broker.activateConnect(seen[1].requestId);
    await next;
  });

  test("a request with no answer fails after the time limit", async () => {
    const quick = new SshBroker({ events, requestTimeoutMs: 20 });
    await rejectsWith(quick.connect(PAIR), "no answer from the hub");
    expect(quick.isWaiting(seen[0].requestId)).toBe(false);
  });

  test("a login waits with an explicit request for the pair, so the owner gets one prompt", async () => {
    const explicit = broker.request({ ...PAIR, reason: "deploy" });
    const login = broker.connect(PAIR);

    expect(seen).toHaveLength(1);
    // The answer has to be the one for an explicit request: that one has files.
    expect(broker.activateConnect(seen[0].requestId)).toBe(false);
    expect(broker.activate(seen[0].requestId, ACCESS)).toBe(true);
    expect(await explicit).toEqual(ACCESS);
    await login;
  });

  test("activate does not take the request of a connection", async () => {
    const login = broker.connect(PAIR);
    expect(broker.activate(seen[0].requestId, ACCESS)).toBe(false);
    expect(broker.activateConnect(seen[0].requestId)).toBe(true);
    await login;
  });

  test("failConnects fails the logins that wait and keeps the explicit requests", async () => {
    const explicit = broker.request({ ...PAIR, targetId: "web2" });
    const logins = [rejection(broker.connect(PAIR)), rejection(broker.connect({ ...PAIR, targetId: "web2" }))];

    broker.failConnects("the node was reset");
    expect((await Promise.all(logins)).map(({ message }) => message)).toEqual([
      "the node was reset",
      "the node was reset",
    ]);
    expect(seen.map(({ requestId }) => broker.isWaiting(requestId))).toEqual([true, false]);
    broker.activate(seen[0].requestId, ACCESS);
    expect(await explicit).toEqual(ACCESS);
  });

  test("after a reset, a login makes its own request and does not join an explicit one", async () => {
    const explicit = broker.request(PAIR);
    broker.failConnects("the node was reset");
    const logins = [broker.connect(PAIR), broker.connect(PAIR)];

    expect(seen).toHaveLength(2);
    expect(broker.activateConnect(seen[1].requestId)).toBe(true);
    await Promise.all(logins);
    broker.activate(seen[0].requestId, ACCESS);
    expect(await explicit).toEqual(ACCESS);
  });
});

describe("SshBroker.setTargets", () => {
  test("tells the owner of the broker about each new list", () => {
    const lists: TargetSummary[][] = [];
    const told = new SshBroker({ events, onTargets: (targets) => lists.push(targets) });
    const web = { id: "web1", account: "deploy", address: "10.0.0.5" };
    told.setTargets([web]);
    told.setTargets([]);

    expect(lists).toEqual([[web], []]);
  });
});
