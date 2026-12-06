import { describe, expect, test } from "bun:test";
import type { NodeEvent } from "../../../src/hosts/NodeStreamState";
import { SudoBroker } from "../../../src/sudo/node/SudoBroker";
import { newNodeBus, onNodeEvent } from "../../nodebus";
import { rejectsWith } from "../../support";

function setup(requestTimeoutMs?: number) {
  const events = newNodeBus();
  const seen: NodeEvent[] = [];
  onNodeEvent(events, (event) => seen.push(event));
  const broker = new SudoBroker({ events, ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }) });

  const requestId = (): string => {
    const event = seen.find((item) => item.type === "sudo.request");
    if (event?.type !== "sudo.request") throw new Error("no sudo.request event");
    return event.requestId;
  };

  return { broker, seen, requestId };
}

describe("SudoBroker", () => {
  test("request emits sudo.request with a fresh id and the given instance", () => {
    const { broker, seen } = setup();
    void broker.request({ instanceId: "i1", nonce: "n1", reason: "why" }, () => {}).catch(() => {});
    void broker.request({ instanceId: "i1", nonce: "n2" }, () => {}).catch(() => {});
    expect(seen).toHaveLength(2);
    const [first, second] = seen;
    expect(first).toMatchObject({ type: "sudo.request", instanceId: "i1", nonce: "n1", reason: "why" });
    expect(second).toMatchObject({ type: "sudo.request", instanceId: "i1", nonce: "n2" });
    expect(second).not.toHaveProperty("reason");
    expect(
      first.type === "sudo.request" && second.type === "sudo.request" && first.requestId !== second.requestId,
    ).toBe(true);
  });

  test("link calls onLink and keeps the request waiting", async () => {
    const { broker, requestId } = setup();
    const links: string[] = [];
    const result = broker.request({ instanceId: "i1", nonce: "n" }, (url) => links.push(url));
    expect(broker.link(requestId(), "https://auth.example/x")).toBe(true);
    expect(links).toEqual(["https://auth.example/x"]);
    expect(broker.ticket(requestId(), "tok")).toBe(true);
    expect(await result).toEqual({ token: "tok" });
  });

  test("ticket and link on an unknown or finished id return false", async () => {
    const { broker, requestId } = setup();
    const result = broker.request({ instanceId: "i1", nonce: "n" }, () => {});
    const id = requestId();
    expect(broker.link("nope", "u")).toBe(false);
    expect(broker.ticket("nope", "t")).toBe(false);
    expect(broker.ticket(id, "t")).toBe(true);
    await result;
    expect(broker.ticket(id, "t")).toBe(false);
    expect(broker.link(id, "u")).toBe(false);
    expect(broker.isWaiting(id)).toBe(false);
  });

  test("reject rejects the request with the reason", async () => {
    const { broker, requestId } = setup();
    const result = broker.request({ instanceId: "i1", nonce: "n" }, () => {});
    broker.reject(requestId(), "denied");
    await rejectsWith(result, "denied");
  });

  test("endInstance rejects only the requests of that instance", async () => {
    const { broker, seen } = setup();
    const mine = broker.request({ instanceId: "i1", nonce: "n" }, () => {});
    const other = broker.request({ instanceId: "i2", nonce: "n" }, () => {});
    broker.endInstance("i1", "the instance stopped sudo requests");
    await rejectsWith(mine, "the instance stopped sudo requests");
    const second = seen[1];
    if (second.type !== "sudo.request") throw new Error("event");
    expect(broker.isWaiting(second.requestId)).toBe(true);
    broker.ticket(second.requestId, "t");
    expect(await other).toEqual({ token: "t" });
  });

  test("an abort signal cancels the request and frees it", async () => {
    const { broker, requestId } = setup();
    const controller = new AbortController();
    const result = broker.request({ instanceId: "i1", nonce: "n" }, () => {}, controller.signal);
    const id = requestId();
    controller.abort();
    await rejectsWith(result, "cancelled");
    expect(broker.isWaiting(id)).toBe(false);
  });

  test("an abort tells the hub with sudo.cancel, so that it ends the entry", async () => {
    const { broker, seen, requestId } = setup();
    const controller = new AbortController();
    const result = broker.request({ instanceId: "i1", nonce: "n" }, () => {}, controller.signal);
    controller.abort();
    await rejectsWith(result, "cancelled");
    expect(seen.slice(1)).toEqual([{ type: "sudo.cancel", requestId: requestId() }]);
  });

  test("an abort after the end of a request emits nothing", async () => {
    const { broker, seen, requestId } = setup();
    const controller = new AbortController();
    const result = broker.request({ instanceId: "i1", nonce: "n" }, () => {}, controller.signal);
    broker.ticket(requestId(), "t");
    await result;
    controller.abort();
    broker.reject(requestId(), "late");
    expect(seen.map((event) => event.type)).toEqual(["sudo.request"]);
  });

  test("a signal that is already aborted rejects at once and emits nothing", async () => {
    const { broker, seen } = setup();
    const controller = new AbortController();
    controller.abort();
    await rejectsWith(
      broker.request({ instanceId: "i1", nonce: "n" }, () => {}, controller.signal),
      "cancelled",
    );
    expect(seen).toEqual([]);
  });

  test("a request ends when every hub stream that was open at its start has closed", async () => {
    const { broker, seen } = setup();
    const closeFirst = broker.hubStream();
    const closeSecond = broker.hubStream();
    const both = broker.request({ instanceId: "i1", nonce: "n" }, () => {});
    closeFirst();
    const closeLater = broker.hubStream();
    const onlyLater = broker.request({ instanceId: "i1", nonce: "n" }, () => {});
    const firstId = seen[0]?.type === "sudo.request" ? seen[0].requestId : "";
    expect(broker.isWaiting(firstId)).toBe(true);
    closeSecond();
    await rejectsWith(both, "the hub connection was lost");
    closeLater();
    await rejectsWith(onlyLater, "the hub connection was lost");
    // A closed stream closes once: a second call changes nothing.
    closeLater();
  });

  test("a request without an open hub stream (the hub's own node) does not end when a stream closes", async () => {
    const { broker, requestId } = setup();
    const local = broker.request({ instanceId: "i1", nonce: "n" }, () => {});
    broker.hubStream()();
    expect(broker.isWaiting(requestId())).toBe(true);
    broker.ticket(requestId(), "t");
    expect(await local).toEqual({ token: "t" });
  });

  test("no answer in time rejects with no answer from the hub", async () => {
    const { broker, requestId } = setup(20);
    const result = broker.request({ instanceId: "i1", nonce: "n" }, () => {});
    const id = requestId();
    await rejectsWith(result, "no answer from the hub");
    expect(broker.isWaiting(id)).toBe(false);
  });
});
