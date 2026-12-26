import { describe, expect, test } from "bun:test";
import { failureAnswer, MAX_FRAME } from "../../../src/ssh/agentproto";
import type { AgentRequest } from "../../../src/ssh/agentproto";
import { AgentServer } from "../../../src/ssh/node/AgentServer";
import type { AgentSession } from "../../../src/ssh/node/AgentServer";
import type { AgentTransport, ConnectionHandler, RawConnection } from "../../../src/ssh/node/agenttransport";
import { defined, rejectsWith } from "../../support";

const LIST = Uint8Array.of(0, 0, 0, 1, 11);
/** A request of a type that no agent of the launcher knows. */
const other = (code: number) => Uint8Array.of(0, 0, 0, 1, code);
/** A sign request that ends in the middle of the key blob. */
const CUT_SIGN = Uint8Array.of(0, 0, 0, 5, 13, 0, 0, 1, 0);

/** A transport with no socket: the test opens clients, sends bytes and reads the answers. */
function fakeTransport(stopError?: Error) {
  let acceptFn: ((raw: RawConnection) => ConnectionHandler) | undefined;
  let stops = 0;
  const transport: AgentTransport = {
    listen: (accept) => {
      acceptFn = accept;
      return Promise.resolve({
        path: "fake-endpoint",
        stop: () => {
          stops += 1;
          return stopError ? Promise.reject(stopError) : Promise.resolve();
        },
      });
    },
  };

  const open = () => {
    const answers: Uint8Array[] = [];
    let ends = 0;
    const handler = defined(acceptFn)({
      write: (bytes) => void answers.push(bytes),
      end: () => void (ends += 1),
    });
    return {
      answers,
      ends: () => ends,
      send: (bytes: Uint8Array) => {
        handler.data(bytes);
      },
      close: () => {
        handler.close?.();
      },
    };
  };

  return { transport, open, stops: () => stops };
}

/** Sessions that answer with `answer` and record what the server calls. */
function recorder(answer: (request: AgentRequest) => Promise<Uint8Array>) {
  const sessions: { requests: AgentRequest[]; closes: number }[] = [];

  const open = (): AgentSession => {
    const seen = { requests: [] as AgentRequest[], closes: 0 };
    sessions.push(seen);
    return {
      answer: (request) => {
        seen.requests.push(request);
        return answer(request);
      },
      closed: () => void (seen.closes += 1),
    };
  };

  return { open, sessions };
}

const echoCode = (request: AgentRequest) => Promise.resolve(Uint8Array.of(request.type === "other" ? request.code : 0));

describe("AgentServer", () => {
  test("each connection has its own session and its own frames", async () => {
    const fake = fakeTransport();
    const record = recorder(echoCode);
    const server = new AgentServer(fake.transport, record.open);
    expect(await server.start()).toBe("fake-endpoint");
    const first = fake.open();
    const second = fake.open();
    first.send(LIST.subarray(0, 3));
    second.send(other(99));
    first.send(LIST.subarray(3));
    await Bun.sleep(5);
    expect(record.sessions.map((session) => session.requests)).toEqual([
      [{ type: "identities" }],
      [{ type: "other", code: 99 }],
    ]);
    expect(first.answers).toEqual([Uint8Array.of(0)]);
    expect(second.answers).toEqual([Uint8Array.of(99)]);
  });

  test("the answers of one connection keep the order of the requests", async () => {
    const fake = fakeTransport();
    const gate = Promise.withResolvers<undefined>();
    const record = recorder(async (request) => {
      if (request.type === "identities") await gate.promise;
      return await echoCode(request);
    });
    await new AgentServer(fake.transport, record.open).start();
    const slow = fake.open();
    const quick = fake.open();
    slow.send(Uint8Array.of(...LIST, ...other(98)));
    quick.send(other(97));
    await Bun.sleep(5);
    // The second request waits for the first. Another connection does not.
    expect(record.sessions[0].requests).toHaveLength(1);
    expect(slow.answers).toEqual([]);
    expect(quick.answers).toEqual([Uint8Array.of(97)]);
    gate.resolve(undefined);
    await Bun.sleep(5);
    expect(slow.answers).toEqual([Uint8Array.of(0), Uint8Array.of(98)]);
  });

  test("a session that rejects gives a failure answer and keeps the connection", async () => {
    const fake = fakeTransport();
    const record = recorder((request) =>
      request.type === "identities" ? Promise.reject(new Error("no")) : echoCode(request),
    );
    await new AgentServer(fake.transport, record.open).start();
    const client = fake.open();
    client.send(LIST);
    client.send(other(98));
    await Bun.sleep(5);
    expect(client.answers).toEqual([failureAnswer(), Uint8Array.of(98)]);
    expect(client.ends()).toBe(0);
  });

  test("a frame over the limit and a cut request end that connection only", async () => {
    const fake = fakeTransport();
    const record = recorder(echoCode);
    await new AgentServer(fake.transport, record.open).start();
    const big = fake.open();
    const cut = fake.open();
    const good = fake.open();
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, MAX_FRAME + 1);
    big.send(length);
    cut.send(CUT_SIGN);
    good.send(LIST);
    await Bun.sleep(5);
    expect([big.ends(), cut.ends(), good.ends()]).toEqual([1, 1, 0]);
    expect([big.answers, cut.answers]).toEqual([[], []]);
    expect(good.answers).toHaveLength(1);
  });

  test("the session hears that its client left, also while a request waits", async () => {
    const fake = fakeTransport();
    const gate = Promise.withResolvers<Uint8Array>();
    const record = recorder(() => gate.promise);
    await new AgentServer(fake.transport, record.open).start();
    const client = fake.open();
    fake.open();
    client.send(LIST);
    await Bun.sleep(5);
    client.close();
    expect(record.sessions.map((session) => session.closes)).toEqual([1, 0]);
    gate.resolve(failureAnswer());
  });

  test("a second start is refused while it runs, and stop allows a new start", async () => {
    const fake = fakeTransport();
    const server = new AgentServer(fake.transport, recorder(echoCode).open);
    await server.stop();
    expect(fake.stops()).toBe(0);
    await server.start();
    await rejectsWith(server.start(), "already started");
    await server.stop();
    await server.stop();
    expect(fake.stops()).toBe(1);
    expect(await server.start()).toBe("fake-endpoint");
  });

  test("a transport that fails to stop does not fail the stop", async () => {
    const fake = fakeTransport(new Error("busy"));
    const server = new AgentServer(fake.transport, recorder(echoCode).open);
    await server.start();
    await server.stop();
    expect(fake.stops()).toBe(1);
  });
});
