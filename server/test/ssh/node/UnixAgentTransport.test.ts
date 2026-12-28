import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RawConnection, TransportListener } from "../../../src/ssh/node/agenttransport";
import { UnixAgentTransport } from "../../../src/ssh/node/UnixAgentTransport";
import type { UnixAgentTransportOptions } from "../../../src/ssh/node/UnixAgentTransport";
import { rejectsWith } from "../../support";

/** Waits up to two seconds. The checks after it say what is wrong when the time is over. */
async function waitFor(check: () => boolean): Promise<void> {
  for (let round = 0; round < 400 && !check(); round += 1) await Bun.sleep(5);
}

let dir: string;
let path: string;
let listener: TransportListener | undefined;

/** What the transport reported for one client. */
interface Accepted {
  raw: RawConnection;
  received: number[];
  closes: number;
}

let accepted: Accepted[];

async function listen(options: Partial<UnixAgentTransportOptions> = {}): Promise<TransportListener> {
  listener = await new UnixAgentTransport({ path, topDir: dir, ...options }).listen((raw) => {
    const entry: Accepted = { raw, received: [], closes: 0 };
    accepted.push(entry);
    return {
      data: (chunk) => void entry.received.push(...chunk),
      close: () => void (entry.closes += 1),
    };
  });
  return listener;
}

/** Connects a client that collects the bytes it gets. */
async function connect(): Promise<{ socket: Bun.Socket; bytes: () => number }> {
  let count = 0;
  const socket = await Bun.connect({
    unix: path,
    socket: { data: (_socket, chunk) => void (count += chunk.length) },
  });
  await waitFor(() => accepted.length > 0);
  return { socket, bytes: () => count };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "unixagent-"));
  path = join(dir, "agent.sock");
  accepted = [];
});

afterEach(async () => {
  await listener?.stop();
  listener = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe("UnixAgentTransport", () => {
  test("reports the close of a client once", async () => {
    await listen();
    const { socket } = await connect();
    socket.write(Uint8Array.of(1, 2));
    await waitFor(() => accepted[0].received.length === 2);
    expect(accepted[0].closes).toBe(0);
    socket.end();
    await waitFor(() => accepted[0].closes > 0);
    await listener?.stop();
    await Bun.sleep(20);
    expect(accepted[0].closes).toBe(1);
  });

  test("reports the close of a client that is cut off", async () => {
    await listen();
    const { socket } = await connect();
    socket.terminate();
    await waitFor(() => accepted[0].closes > 0);
    await Bun.sleep(20);
    expect(accepted[0].closes).toBe(1);
  });

  test("reports the close once when the agent ends the connection", async () => {
    await listen();
    await connect();
    accepted[0].raw.end();
    await waitFor(() => accepted[0].closes > 0);
    await Bun.sleep(20);
    expect(accepted[0].closes).toBe(1);
  });

  test("stop closes the open connections, reports each and removes the socket file", async () => {
    const running = await listen();
    expect(running.path).toBe(path);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await connect();
    await running.stop();
    await waitFor(() => accepted[0].closes > 0);
    expect(accepted[0].closes).toBe(1);
    expect(await Bun.file(path).exists()).toBe(false);
  });

  test("a write that the client does not take at once arrives later", async () => {
    await listen();
    const { bytes } = await connect();
    const size = 4 * 1024 * 1024;
    accepted[0].raw.write(new Uint8Array(size));
    await waitFor(() => bytes() === size);
    expect(bytes()).toBe(size);
  });

  test("gives the socket to the owner, and a failure leaves no file", async () => {
    const owners: string[] = [];
    await listen({
      owner: { uid: 12, gid: 34 },
      chown: (_staged, uid, gid) => {
        owners.push(`${uid}:${gid}`);
        return Promise.resolve();
      },
    });
    expect(owners).toEqual(["12:34"]);
    await listener?.stop();
    await rejectsWith(
      listen({ owner: { uid: 12, gid: 34 }, chown: () => Promise.reject(new Error("no chown")) }),
      "no chown",
    );
    expect(await Bun.file(path).exists()).toBe(false);
    expect(await readdir(join(dir, ".stage"))).toEqual([]);
  });
});
