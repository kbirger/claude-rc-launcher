import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HostClient } from "../../../src/hosts";
import type { PushMessage } from "../../../src/push";
import { CATCH_UP_BY } from "../../../src/sudo/hub/catchUp";
import { canonicalChange, deviceId, fingerprint, publicKeyOf, shortFingerprint } from "../../../src/sudo/hub/change";
import type { ChangeRequest, DeviceKey } from "../../../src/sudo/hub/change";
import type { SignerSummary } from "../../../src/sudo/hub/SignerCache";
import { ChangeRefused, SudoChangeService } from "../../../src/sudo/hub/SudoChangeService";
import { SudoDeviceStore } from "../../../src/sudo/hub/SudoDeviceStore";
import type { ChangeRecord, EnrolledDevice } from "../../../src/sudo/hub/SudoDeviceStore";
import { testHubBus } from "../../hubbus";

const NOW = 1_800_000_000_000;
const DAY_MS = 86_400_000;

/** A ticket in the form of a signed token whose payload names the request of a change. The hub checks no signature. */
function ticketFor(record: { nonce: string }, signature = "c2ln"): string {
  const payload = Buffer.from(JSON.stringify({ nonce: record.nonce, sub: "alice" })).toString("base64url");

  return `eyJhbGciOiJFUzI1NiJ9.${payload}.${signature}`;
}

const KEY = {
  crv: "P-256",
  kty: "EC",
  // eslint-disable-next-line id-length -- `x` is the member name that the JWK format defines
  x: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
  // eslint-disable-next-line id-length -- `y` is the member name that the JWK format defines
  y: "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI",
} as const;
const KID = deviceId(KEY);

/** How a fake node answers. `offline`: every call fails like a lost connection. */
interface FakeNode {
  signers?: { node: string; authentik: boolean; devices: unknown[] } | "none" | "unavailable";
  apply?: { result: "applied" | "already" } | { error: string; refused?: true };
  applyStatus?: number;
  /** The answer to an apply waits for this. */
  hold?: Promise<unknown>;
  /** The answer to a signers call waits for this. */
  signersHold?: Promise<unknown>;
  offline?: boolean;
}

interface Call {
  host: string;
  method: string;
  path: string;
  json: unknown;
}

/** A store that keeps each write, so that a test ends only after the last write landed. */
class TrackedStore extends SudoDeviceStore {
  readonly writes: Promise<void>[] = [];

  override saveChange(record: ChangeRecord): Promise<void> {
    return this.track(super.saveChange(record));
  }

  override saveDevice(device: EnrolledDevice): Promise<void> {
    return this.track(super.saveDevice(device));
  }

  override removeDevice(kid: string): Promise<void> {
    return this.track(super.removeDevice(kid));
  }

  override saveSigners(signers: Record<string, SignerSummary>): Promise<void> {
    return this.track(super.saveSigners(signers));
  }

  override saveDeclined(kid: string, hostIds: string[]): Promise<void> {
    return this.track(super.saveDeclined(kid, hostIds));
  }

  /** Waits until no write is open, also the writes that the work of a finished write began. */
  async settle(): Promise<void> {
    let seen = -1;

    while (seen !== this.writes.length) {
      seen = this.writes.length;
      await Promise.allSettled(this.writes);
      for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve));
    }
  }

  private track(write: Promise<void>): Promise<void> {
    this.writes.push(write);

    return write;
  }
}

/** The rigs of the running test: a test can make more than one. */
const rigs: { folder: string; teardown: () => Promise<void> }[] = [];

afterEach(async () => {
  // A write that is still open after the test must land before its folder goes, or it re-creates the folder.
  for (const rig of rigs.splice(0)) {
    await rig.teardown();
    await rm(rig.folder, { recursive: true, force: true });
  }
});

/** The answer of `GET /api/sudo/signers`: 404 for no sudo, 503 for a helper that cannot answer now. */
function signersAnswer(signers: FakeNode["signers"]): { status: number; body: unknown } {
  if (signers === "unavailable") return { status: 503, body: { error: "elevate.json is locked" } };
  if (signers === "none" || !signers) return { status: 404, body: { error: "no signers" } };

  return { status: 200, body: signers };
}

function fakeClient(host: string, nodes: Record<string, FakeNode>, calls: Call[]): HostClient {
  return {
    call: (method, callPath, options) => {
      const node = nodes[host];
      calls.push({ host, method, path: callPath, json: options?.json });
      if (node.offline) return Promise.reject(new Error("unreachable"));

      if (callPath === "/api/sudo/signers") {
        const answer = signersAnswer(node.signers);

        return node.signersHold ? node.signersHold.then(() => answer) : Promise.resolve(answer);
      }

      const answer = { status: node.applyStatus ?? 200, body: node.apply ?? { result: "applied" } };

      return node.hold ? node.hold.then(() => answer) : Promise.resolve(answer);
    },
    stream: () => Promise.reject(new Error("no stream")),
  };
}

/** A started service on fake nodes. `storeDir`: the folder of an earlier rig, for a restart. */
async function setup(nodes: Record<string, FakeNode>, storeDir?: string, hostName?: (hostId: string) => string) {
  const folder = storeDir ? path.dirname(storeDir) : await mkdtemp(path.join(tmpdir(), "sudo-changes-"));
  let now = NOW;
  const calls: Call[] = [];
  const audit: string[] = [];
  const added: { id: string; nonce: string; exp: number }[] = [];
  const ended: string[] = [];
  const pushes: PushMessage[] = [];
  const timers: { fn: () => void; at: number; cleared: boolean }[] = [];
  const dir = storeDir ?? path.join(folder, "sudo");
  const store = new TrackedStore(dir, () => now);
  const bus = testHubBus();
  let counter = 0;

  const service = new SudoChangeService({
    store,
    client: (host) => (host in nodes ? fakeClient(host, nodes, calls) : undefined),
    hostIds: () => Object.keys(nodes),
    approvals: {
      addChange: (entry) => void added.push(entry),
      endChange: (id) => void ended.push(id),
    },
    audit: (line) => void audit.push(line),
    push: (message) => void pushes.push(message),
    ...(hostName ? { hostName } : {}),
    now: () => now,
    timers: {
      setTimeout: (fn, ms) => {
        const handle = { fn, at: now + ms, cleared: false };
        timers.push(handle);
        return handle;
      },
      clearTimeout: (handle) => {
        if (handle) (handle as { cleared: boolean }).cleared = true;
      },
    },
    newId: () => `c${++counter}`,
    random: () => "AAAAAAAAAAAAAAAAAAAAAA",
  });

  /** Lets the work in the background run, until its writes landed. */
  const flush = async () => {
    for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve));
    await store.settle();
  };

  const advance = async (ms: number) => {
    now += ms;

    for (const handle of [...timers]) {
      if (handle.cleared || handle.at > now) continue;
      handle.cleared = true;
      handle.fn();
    }

    await flush();
  };

  await service.start();
  const off = service.listen(bus);
  rigs.push({
    folder,
    teardown: async () => {
      off();
      service.stop();
      await store.settle();
    },
  });
  const applies = () => calls.filter((call) => call.path === "/api/sudo/devices/apply");

  /** Approves a change with a ticket for it, and waits for the delivery, which runs on its own. */
  const approve = async (record: ChangeRecord, ticket = ticketFor(record)) => {
    const result = await service.approve(record.id, ticket);
    await flush();
    return result;
  };

  return {
    service,
    store,
    bus,
    calls,
    audit,
    added,
    ended,
    pushes,
    timers,
    advance,
    flush,
    off,
    applies,
    dir,
    approve,
  };
}

const addInput = { name: "Pixel", approver: "alice", key: KEY };
const NOT_A_KEY = "the key is not a P-256 public key";

/** The error of a promise that must reject, or undefined when it resolves. */
async function failureOf(promise: Promise<unknown>): Promise<Error | undefined> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }

  return undefined;
}

async function refusalOf(promise: Promise<unknown>): Promise<string | undefined> {
  return (await failureOf(promise))?.message;
}

describe("SudoChangeService signers", () => {
  test("caches each host: its node name and counts, or null when it has no sudo", async () => {
    const rig = await setup({
      local: { signers: { node: "aihub", authentik: true, devices: [{ kid: "d-1", key: "never kept" }, {}] } },
      pi: { signers: "none" },
    });

    // Only the ids of the devices are kept, never a key.
    expect(rig.service.signers()).toEqual({
      local: { authentik: true, devices: 2, kids: ["d-1"], reported: [], node: "aihub", seenAt: NOW },
      pi: null,
    });
  });

  test("a restart keeps the last signers, so an offline node still gets a new change", async () => {
    const nodes: Record<string, FakeNode> = {
      local: { signers: { node: "aihub", authentik: true, devices: [] } },
      pi: { signers: { node: "pi", authentik: true, devices: [] } },
    };
    const first = await setup(nodes);
    await first.flush();
    first.service.stop();
    nodes.pi.offline = true;
    const again = await setup(nodes, first.dir);
    const change = await again.service.beginAdd(addInput, "alice");

    expect(again.service.signers().pi).toEqual({
      authentik: true,
      devices: 0,
      kids: [],
      reported: [],
      node: "pi",
      seenAt: NOW,
    });
    expect(change.nodes).toEqual(["aihub", "pi"]);
    expect(change.perNode).toEqual({ local: "waiting", pi: "waiting" });
  });

  test("a host that answers 404 later leaves the change list, also after a restart", async () => {
    const nodes: Record<string, FakeNode> = { pi: { signers: { node: "pi", authentik: true, devices: [] } } };
    const first = await setup(nodes);
    nodes.pi.signers = "none";
    first.bus.publish("host.online", { host: "pi" });
    await first.flush();
    first.service.stop();
    nodes.pi.offline = true;
    const again = await setup(nodes, first.dir);

    expect(again.service.signers()).toEqual({});
    expect(await refusalOf(again.service.beginAdd(addInput, "alice"))).toBe("no node has sudo set up");
  });

  test("a host whose helper cannot answer now (503) keeps its last signers and stays in a removal", async () => {
    const nodes: Record<string, FakeNode> = {
      pi: { signers: { node: "pi", authentik: true, devices: [{ kid: KID }] } },
    };
    const rig = await setup(nodes);
    nodes.pi.signers = "unavailable";
    rig.bus.publish("host.online", { host: "pi" });
    await rig.flush();

    expect(rig.service.signers().pi).toMatchObject({ node: "pi", kids: [KID] });
    expect((await rig.service.beginRemove(KID, "alice")).nodes).toEqual(["pi"]);
  });

  test("an unreachable host keeps no entry, and gets one when it comes online", async () => {
    const nodes: Record<string, FakeNode> = {
      pi: { offline: true, signers: { node: "pi", authentik: false, devices: [] } },
    };
    const rig = await setup(nodes);
    expect(rig.service.signers()).toEqual({});

    nodes.pi.offline = false;
    rig.bus.publish("host.online", { host: "pi" });
    await rig.flush();

    expect(rig.service.signers()).toEqual({
      pi: { authentik: false, devices: 0, kids: [], reported: [], node: "pi", seenAt: NOW },
    });
  });

  test("a removed host leaves the cache", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    rig.bus.publish("host.removed", { host: "pi" });

    expect(rig.service.signers()).toEqual({});
  });

  test("a refresh under way when its host is removed does not bring the host back", async () => {
    let release = () => {};

    const nodes: Record<string, FakeNode> = { pi: { signers: { node: "pi", authentik: true, devices: [] } } };
    const rig = await setup(nodes);
    nodes.pi.signersHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    rig.bus.publish("host.online", { host: "pi" });
    await rig.flush();
    // The host leaves the configuration (its client is gone) while its answer is on the way.
    delete nodes.pi;
    rig.bus.publish("host.removed", { host: "pi" });
    release();
    await rig.flush();

    expect(rig.service.signers()).toEqual({});
  });

  test("a stored host that is no longer configured is dropped at start", async () => {
    const nodes: Record<string, FakeNode> = {
      local: { signers: { node: "aihub", authentik: true, devices: [] } },
      old: { signers: { node: "old", authentik: true, devices: [] } },
    };
    const first = await setup(nodes);
    await first.flush();
    first.service.stop();
    delete nodes.old;
    const again = await setup(nodes, first.dir);
    await again.flush();
    const change = await again.service.beginAdd(addInput, "alice");
    const file = JSON.parse(await readFile(path.join(first.dir, "devices.json"), "utf8")) as { signers: object };

    expect(change.nodes).toEqual(["aihub"]);
    expect(Object.keys(again.service.signers())).toEqual(["local"]);
    expect(Object.keys(file.signers)).toEqual(["local"]);
  });
});

describe("SudoChangeService beginAdd", () => {
  test("names every node with sudo by its node name, and registers the approval", async () => {
    const rig = await setup({
      local: { signers: { node: "aihub", authentik: true, devices: [] } },
      kir: { signers: { node: "kirhub", authentik: false, devices: [] } },
      pi: { signers: "none" },
    });
    const change = await rig.service.beginAdd(addInput, "alice");
    const exp = NOW / 1000 + 86_400;
    const request: ChangeRequest = {
      // eslint-disable-next-line id-length -- `v` is the version field of the request format
      v: 3,
      op: "device-add",
      nodes: ["aihub", "kirhub"],
      device: { kid: KID, name: "Pixel", approver: "alice", key: KEY },
      rand: "AAAAAAAAAAAAAAAAAAAAAA",
      exp,
    };

    expect(change).toMatchObject({
      id: "c1",
      op: "device-add",
      nodes: ["aihub", "kirhub"],
      hosts: { local: "aihub", kir: "kirhub" },
      exp,
      createdAt: NOW,
      state: "pending",
      perNode: { local: "waiting", kir: "waiting" },
    });
    expect(Buffer.from(change.nonce, "base64url").toString("utf8")).toBe(canonicalChange(request));
    expect(rig.added).toEqual([{ id: "c1", nonce: change.nonce, exp }]);
    expect(rig.service.pending().map((entry) => entry.id)).toEqual(["c1"]);
    expect(rig.applies()).toEqual([]);
  });

  test("refuses when no node has sudo", async () => {
    const rig = await setup({ pi: { signers: "none" } });

    const error = await failureOf(rig.service.beginAdd(addInput, "alice"));

    expect(error).toBeInstanceOf(ChangeRefused);
    expect(error?.message).toBe("no node has sudo set up");
  });

  test("refuses when two hosts report one node name", async () => {
    const rig = await setup({
      one: { signers: { node: "same", authentik: true, devices: [] } },
      two: { signers: { node: "same", authentik: true, devices: [] } },
    });

    expect(await refusalOf(rig.service.beginAdd(addInput, "alice"))).toBe("two hosts report the node name same");
  });

  test("refuses a name, an approver or a node name with a character that cannot be sent", async () => {
    const refused = "the name has a character that cannot be sent";
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });

    expect(await refusalOf(rig.service.beginAdd({ ...addInput, name: "a\nb" }, "alice"))).toBe(refused);
    expect(await refusalOf(rig.service.beginAdd({ ...addInput, approver: "x\ud800" }, "alice"))).toBe(refused);

    const bad = await setup({ pi: { signers: { node: "p\u0007i", authentik: true, devices: [] } } });
    expect(await refusalOf(bad.service.beginAdd(addInput, "alice"))).toBe(refused);
  });

  test("refuses a key that is not a P-256 key of 32-byte coordinates, and an empty name", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });

    // eslint-disable-next-line id-length -- `x` is the member name that the JWK format defines
    const shortKey = { ...KEY, x: "AQ" };
    const otherCurve = { ...KEY, crv: "P-384" };

    expect(await refusalOf(rig.service.beginAdd({ ...addInput, key: shortKey }, "alice"))).toBe(NOT_A_KEY);
    expect(await refusalOf(rig.service.beginAdd({ ...addInput, key: otherCurve }, "alice"))).toBe(NOT_A_KEY);
    expect(await refusalOf(rig.service.beginAdd({ ...addInput, name: "" }, "alice"))).toBe("the name is empty");
  });

  test("refuses a second change of a device while one waits", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    await rig.service.beginAdd(addInput, "alice");

    expect(await refusalOf(rig.service.beginRemove(KID, "alice"))).toBe("a change of this device waits for approval");
    expect(await refusalOf(rig.service.beginAdd(addInput, "alice"))).toBe("a change of this device waits for approval");
  });

  test("an enrolled device can be added again: a node that missed it gets it, the others answer already", async () => {
    const nodes: Record<string, FakeNode> = {
      one: { signers: { node: "one", authentik: true, devices: [] } },
      two: { signers: { node: "two", authentik: true, devices: [] } },
    };
    const rig = await setup(nodes);
    const first = await rig.service.beginAdd(addInput, "alice");
    nodes.two.offline = true;
    await rig.approve(first);
    for (let hours = 0; hours <= 24; hours++) await rig.advance(3_600_000);
    expect(rig.store.change(first.id)?.perNode).toEqual({ one: "applied", two: "expired" });
    expect(rig.service.devices().map((device) => device.kid)).toEqual([KID]);

    nodes.two.offline = false;
    nodes.one.apply = { result: "already" };
    const again = await rig.service.beginAdd(addInput, "alice");
    await rig.approve(again);

    expect(rig.store.change(again.id)?.perNode).toEqual({ one: "already", two: "applied" });
    expect(rig.service.devices().map((device) => device.kid)).toEqual([KID]);
  });

  test("a restart gives the pending changes to the approval path again", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");
    const added: unknown[] = [];
    const again = new SudoChangeService({
      store: new SudoDeviceStore(rig.dir, () => NOW),
      client: () => undefined,
      hostIds: () => [],
      approvals: { addChange: (entry) => void added.push(entry), endChange: () => {} },
      audit: () => {},
      now: () => NOW,
    });
    await again.start();
    again.stop();

    expect(added).toEqual([{ id: change.id, nonce: change.nonce, exp: change.exp }]);
  });

  test("refuses a change over 16384 bytes", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });

    const long = rig.service.beginAdd({ ...addInput, name: "n".repeat(17_000) }, "alice");

    expect(await refusalOf(long)).toBe("the change is too long");
  });
});

describe("SudoChangeService push", () => {
  const nodes = (): Record<string, FakeNode> => ({
    local: { signers: { node: "aihub", authentik: true, devices: [] } },
  });

  test("a new add sends one push with the device name, the nodes and the change id, and no key", async () => {
    const rig = await setup(nodes());
    const change = await rig.service.beginAdd(addInput, "alice");

    expect(rig.pushes).toEqual([
      {
        title: "Sudo device change",
        body: "Add the sudo device Pixel on aihub",
        url: "/access",
        tag: `change-${change.id}`,
        changeId: change.id,
      },
    ]);
  });

  test("an approval closes the notification of the change", async () => {
    const rig = await setup(nodes());
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.approve(change);

    expect(rig.pushes.at(-1)).toMatchObject({ tag: `change-${change.id}`, changeId: change.id, close: true });
  });

  test("a denial closes it once; a second denial sends nothing", async () => {
    const rig = await setup(nodes());
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.service.deny(change.id, "alice");
    await rig.service.deny(change.id, "alice");

    expect(rig.pushes.filter((message) => message.close)).toHaveLength(1);
  });

  test("a removal names an unknown device by its id", async () => {
    const rig = await setup({ local: { signers: { node: "aihub", authentik: true, devices: [] } } });
    await rig.service.beginRemove(KID, "alice");

    expect(rig.pushes[0]?.body).toBe(`Remove the sudo device ${KID} on aihub`);
  });

  test("names the nodes by the display names of their hosts, not by their node names", async () => {
    const names: Record<string, string> = { local: "hub", win: "kirstation4" };
    const twoNodes = { ...nodes(), win: { signers: { node: "WIN", authentik: true, devices: [] } } };
    const rig = await setup(twoNodes, undefined, (hostId) => names[hostId] ?? hostId);
    await rig.service.beginAdd(addInput, "alice");

    expect(rig.pushes[0]?.body).toBe("Add the sudo device Pixel on hub, kirstation4");
  });
});

describe("SudoChangeService delivery", () => {
  test("an approved add goes to every node, and the device is enrolled once a node has it", async () => {
    const rig = await setup({
      local: { signers: { node: "aihub", authentik: true, devices: [] } },
      kir: { signers: { node: "kirhub", authentik: true, devices: [] }, apply: { result: "already" } },
    });
    const change = await rig.service.beginAdd(addInput, "alice");

    expect(await rig.approve(change)).toEqual({ ok: true });
    expect(rig.applies().map((call) => [call.host, call.json])).toEqual([
      ["local", { ticket: ticketFor(change) }],
      ["kir", { ticket: ticketFor(change) }],
    ]);
    expect(rig.store.change(change.id)).toMatchObject({
      state: "approved",
      ticket: ticketFor(change),
      perNode: { local: "applied", kir: "already" },
    });
    expect(rig.service.devices()).toEqual([
      { kid: KID, name: "Pixel", approver: "alice", key: KEY, fingerprint: fingerprint(KEY), addedAt: NOW },
    ]);
    expect(rig.service.pending()).toEqual([]);
  });

  test("an offline node stays waiting and gets the change when it comes online", async () => {
    const nodes: Record<string, FakeNode> = {
      local: { signers: { node: "aihub", authentik: true, devices: [] } },
      pi: { signers: { node: "pi", authentik: true, devices: [] } },
    };
    const rig = await setup(nodes);
    const change = await rig.service.beginAdd(addInput, "alice");
    nodes.pi.offline = true;
    await rig.approve(change);

    expect(rig.store.change(change.id)?.perNode).toEqual({ local: "applied", pi: "waiting" });

    nodes.pi.offline = false;
    rig.bus.publish("host.online", { host: "pi" });
    await rig.flush();

    expect(rig.store.change(change.id)?.perNode).toEqual({ local: "applied", pi: "applied" });
  });

  test("the timer retries a waiting node", async () => {
    const nodes: Record<string, FakeNode> = { pi: { signers: { node: "pi", authentik: true, devices: [] } } };
    const rig = await setup(nodes);
    const change = await rig.service.beginAdd(addInput, "alice");
    nodes.pi.offline = true;
    await rig.approve(change);
    nodes.pi.offline = false;
    await rig.advance(60_000);

    expect(rig.store.change(change.id)?.perNode).toEqual({ pi: "applied" });
  });

  test("a node that is offline until the end of the change shows expired", async () => {
    const nodes: Record<string, FakeNode> = { pi: { signers: { node: "pi", authentik: true, devices: [] } } };
    const rig = await setup(nodes);
    const change = await rig.service.beginAdd(addInput, "alice");
    nodes.pi.offline = true;
    await rig.approve(change);

    for (let hours = 0; hours <= 24; hours++) await rig.advance(3_600_000);

    expect(rig.store.change(change.id)?.perNode).toEqual({ pi: "expired" });
    expect(rig.service.devices()).toEqual([]);

    nodes.pi.offline = false;
    const before = rig.applies().length;
    rig.bus.publish("host.online", { host: "pi" });
    await rig.flush();
    expect(rig.applies().length).toBe(before);
  });

  test("a delivery under way at the end of the change is not marked expired, and its late answer counts", async () => {
    let release = () => {};

    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] }, hold } });
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.approve(change);
    for (let hours = 0; hours <= 24; hours++) await rig.advance(3_600_000);
    expect(rig.store.change(change.id)?.perNode).toEqual({ pi: "waiting" });

    release();
    await rig.flush();

    expect(rig.store.change(change.id)?.perNode).toEqual({ pi: "applied" });
    expect(rig.service.devices().map((device) => device.kid)).toEqual([KID]);
  });

  test("an error that is not a refusal of the ticket leaves the node waiting, and the next turn sends it again", async () => {
    const nodes: Record<string, FakeNode> = {
      pi: { signers: { node: "pi", authentik: true, devices: [] }, apply: { error: "elevate.json is locked" } },
    };
    const rig = await setup(nodes);
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.approve(change);

    expect(rig.store.change(change.id)?.perNode).toEqual({ pi: "waiting" });

    nodes.pi.apply = { result: "applied" };
    await rig.advance(60_000);

    expect(rig.applies()).toHaveLength(2);
    expect(rig.store.change(change.id)?.perNode).toEqual({ pi: "applied" });
  });

  test("a refusal is recorded and not retried", async () => {
    const nodes: Record<string, FakeNode> = {
      pi: { signers: { node: "pi", authentik: true, devices: [] }, apply: { error: "ticket expired", refused: true } },
    };
    const rig = await setup(nodes);
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.approve(change);

    expect(rig.store.change(change.id)?.perNode).toEqual({ pi: { refused: "ticket expired" } });
    expect(rig.service.devices()).toEqual([]);

    rig.bus.publish("host.online", { host: "pi" });
    await rig.advance(60_000);
    expect(rig.applies()).toHaveLength(1);
  });

  test("a node that refuses the ticket form (400) is recorded as refused", async () => {
    const rig = await setup({
      pi: {
        signers: { node: "pi", authentik: true, devices: [] },
        applyStatus: 400,
        apply: { error: "ticket must be a signed token" },
      },
    });
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.approve(change);

    expect(rig.store.change(change.id)?.perNode).toEqual({ pi: { refused: "ticket must be a signed token" } });
  });

  test("the signers of a node are read again after it applied a change", async () => {
    const nodes: Record<string, FakeNode> = { pi: { signers: { node: "pi", authentik: true, devices: [] } } };
    const rig = await setup(nodes);
    const add = await rig.service.beginAdd(addInput, "alice");
    // The node now holds the device, as it does after it applied the add.
    nodes.pi.signers = { node: "pi", authentik: true, devices: [{ kid: KID }] };
    await rig.approve(add);

    expect(rig.service.overview().nodes.pi).toMatchObject({ devices: 1, kids: [KID] });

    const removal = await rig.service.beginRemove(KID, "alice");
    nodes.pi.signers = { node: "pi", authentik: true, devices: [] };
    await rig.approve(removal);

    expect(rig.service.overview().nodes.pi).toMatchObject({ devices: 0, kids: [] });
  });

  test("a failed read of the signers does not change the result of a delivery", async () => {
    const nodes: Record<string, FakeNode> = { pi: { signers: { node: "pi", authentik: true, devices: [] } } };
    const rig = await setup(nodes);
    const add = await rig.service.beginAdd(addInput, "alice");
    nodes.pi.signers = "none";
    await rig.approve(add);

    expect(rig.store.change(add.id)?.perNode).toEqual({ pi: "applied" });
  });

  test("an approved removal takes the device out at once", async () => {
    const nodes: Record<string, FakeNode> = { pi: { signers: { node: "pi", authentik: true, devices: [] } } };
    const rig = await setup(nodes);
    const add = await rig.service.beginAdd(addInput, "alice");
    await rig.approve(add);
    const removal = await rig.service.beginRemove(KID, "alice");
    nodes.pi.offline = true;

    expect(removal).toMatchObject({ op: "device-remove", device: { kid: KID }, nodes: ["pi"] });
    await rig.approve(removal);
    expect(rig.service.devices()).toEqual([]);
    expect(rig.store.change(removal.id)?.perNode).toEqual({ pi: "waiting" });
  });

  test("beginRemove refuses an id that is not a device id", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });

    expect(await refusalOf(rig.service.beginRemove("../d-0123456789abcdef", "alice"))).toBe("not a device id");
  });
});

describe("SudoChangeService approval", () => {
  test("a deny ends the change and its approval entry", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");

    expect(await rig.service.deny(change.id, "alice")).toBe(true);
    expect(rig.store.change(change.id)?.state).toBe("denied");
    expect(rig.ended).toEqual([change.id]);
    expect(rig.service.pending()).toEqual([]);
    expect(await rig.approve(change)).toEqual({ ok: false, error: "unknown or finished change" });
    expect(await rig.service.deny(change.id, "alice")).toBe(false);
    expect(rig.applies()).toEqual([]);
  });

  test("a second approval of a finished change is refused", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.approve(change);

    expect(await rig.approve(change, ticketFor(change, "b3RoZXI"))).toEqual({
      ok: false,
      error: "unknown or finished change",
    });
    expect(rig.store.change(change.id)?.ticket).toBe(ticketFor(change));
    expect(rig.applies()).toHaveLength(1);
  });

  test("a ticket that is not a signed token is refused", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");

    expect(await rig.service.approve(change.id, "not a ticket")).toEqual({
      ok: false,
      error: "the ticket is not a signed token",
    });
    expect(rig.store.change(change.id)?.state).toBe("pending");
  });

  test("a device ticket of a key that no node trusts is refused and the change stays pending", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");
    const stranger = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const kid = deviceId(publicKeyOf(stranger.publicKey.export({ format: "jwk" }) as unknown as DeviceKey));
    const header = Buffer.from(JSON.stringify({ alg: "ES256", kid })).toString("base64url");
    const body = Buffer.from(JSON.stringify({ nonce: change.nonce, sub: "alice" })).toString("base64url");
    const ticket = `${header}.${body}.c2ln`;

    expect(await rig.service.approve(change.id, ticket, "device")).toEqual({
      ok: false,
      error: `no node trusts the key ${kid}`,
    });
    expect(rig.store.change(change.id)).toMatchObject({ state: "pending", perNode: { pi: "waiting" } });
    expect(rig.ended).toEqual([]);
    // The same ticket from authentik's path is not judged by device kids.
    expect(await rig.service.approve(change.id, ticket)).toEqual({ ok: true });
  });

  test("a device ticket with a bad signature from an enrolled device is refused and the change stays pending", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const device = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const key = publicKeyOf(device.publicKey.export({ format: "jwk" }) as unknown as DeviceKey);
    const enroll = await rig.service.beginAdd({ ...addInput, key }, "alice");
    await rig.approve(enroll);
    expect(rig.service.devices().map((entry) => entry.kid)).toEqual([deviceId(key)]);
    const removal = await rig.service.beginRemove(deviceId(key), "alice");
    // The signature is not the device's.
    const ticket = ticketFor(removal).replace(
      /^[^.]+/,
      Buffer.from(JSON.stringify({ alg: "ES256", kid: deviceId(key) })).toString("base64url"),
    );

    expect(await rig.service.approve(removal.id, ticket, "device")).toEqual({
      ok: false,
      error: `the ticket signature does not match device ${deviceId(key)}`,
    });
    expect(rig.store.change(removal.id)?.state).toBe("pending");
  });

  test("a ticket for another change is refused and changes nothing", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const add = await rig.service.beginAdd(addInput, "alice");
    await rig.approve(add);
    const removal = await rig.service.beginRemove(KID, "alice");
    const noNonce = `eyJhbGciOiJFUzI1NiJ9.${Buffer.from("{}").toString("base64url")}.c2ln`;
    const notJson = "eyJhbGciOiJFUzI1NiJ9.bm90IGpzb24.c2ln";

    for (const ticket of [ticketFor(add), noNonce, notJson]) {
      expect(await rig.approve(removal, ticket)).toEqual({ ok: false, error: "the ticket is not for this change" });
    }

    expect(rig.store.change(removal.id)).toMatchObject({ state: "pending", perNode: { pi: "waiting" } });
    expect(rig.store.change(removal.id)?.ticket).toBeUndefined();
    expect(rig.service.devices().map((device) => device.kid)).toEqual([KID]);
    expect(rig.ended).toEqual([add.id]);
    expect(rig.applies()).toHaveLength(1);
  });

  test("an approval entry that ended without an approval ends the change, so a new one can begin", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.service.approvalEnded(change.id, "the sign-in failed");

    expect(rig.store.change(change.id)).toMatchObject({ state: "denied", reason: "the sign-in failed" });
    expect(rig.ended).toEqual([]);
    expect(await rig.approve(change)).toEqual({ ok: false, error: "unknown or finished change" });
    expect((await rig.service.beginAdd(addInput, "alice")).state).toBe("pending");
  });

  test("the end of an approval entry does not touch a change that is no longer pending", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.approve(change);
    await rig.service.approvalEnded(change.id, "the hub restarted");

    expect(rig.store.change(change.id)?.state).toBe("approved");
  });

  test("a pending change expires at its end", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");
    for (let hours = 0; hours < 25; hours++) await rig.advance(3_600_000);

    expect(rig.store.change(change.id)?.state).toBe("expired");
    expect(rig.ended).toEqual([change.id]);
    expect(await rig.approve(change)).toEqual({ ok: false, error: "unknown or finished change" });
  });

  test("a change can still be approved just before its end", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.advance(DAY_MS - 1);

    expect(await rig.approve(change)).toEqual({ ok: true });
  });
});

describe("SudoChangeService store and stop", () => {
  test("the store holds no field named like a secret", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.approve(change);
    const keys: string[] = [];

    const walk = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") {
        for (const [key, inner] of Object.entries(value)) {
          keys.push(key);
          walk(inner);
        }
      }
    };

    walk(JSON.parse(await readFile(path.join(rig.dir, "devices.json"), "utf8")));

    expect(keys).toContain("ticket");
    for (const key of keys) expect(/secret|private|^d$/i.test(key)).toBe(false);
  });

  test("stop ends the subscriptions and the timer", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    rig.off();
    rig.service.stop();

    expect(rig.bus.open("host.online")).toBe(0);
    expect(rig.bus.open("host.removed")).toBe(0);
    expect(rig.timers.every((handle) => handle.cleared)).toBe(true);
  });
});

/** A store whose `load` waits for `release`, and that records a save that came before the load ended. */
class SlowLoadStore extends TrackedStore {
  loadDone = false;
  readonly earlySaves: string[] = [];
  private readonly opener = { open: () => {} };
  private readonly gate = new Promise<void>((resolve) => {
    this.opener.open = resolve;
  });

  release(): void {
    this.opener.open();
  }

  override async load(): Promise<void> {
    await this.gate;
    await super.load();
    this.loadDone = true;
  }

  override saveSigners(signers: Record<string, SignerSummary>): Promise<void> {
    if (!this.loadDone) this.earlySaves.push(Object.keys(signers).join(","));

    return super.saveSigners(signers);
  }
}

describe("SudoChangeService start order", () => {
  /** A service that listens at once and starts later: the store load is held until `release`. */
  async function slowRig(nodes: Record<string, FakeNode>) {
    const folder = await mkdtemp(path.join(tmpdir(), "sudo-changes-"));
    const store = new SlowLoadStore(path.join(folder, "sudo"), () => NOW);
    const bus = testHubBus();
    const audit: string[] = [];

    const service = new SudoChangeService({
      store,
      client: (host) => (host in nodes ? fakeClient(host, nodes, []) : undefined),
      hostIds: () => Object.keys(nodes),
      approvals: { addChange: () => {}, endChange: () => {} },
      audit: (line) => void audit.push(line),
      now: () => NOW,
      timers: { setTimeout: () => ({}), clearTimeout: () => {} },
    });

    const off = service.listen(bus);
    rigs.push({
      folder,
      teardown: async () => {
        off();
        service.stop();
        store.release();
        await store.settle();
      },
    });

    return { service, store, bus, audit };
  }

  const settleTicks = async () => {
    for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve));
  };

  test("a host that comes online before the load ended is refreshed and saved after it", async () => {
    const rig = await slowRig({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    rig.bus.publish("host.online", { host: "pi" });
    await settleTicks();

    expect(rig.store.earlySaves).toEqual([]);
    expect(rig.service.signers()).toEqual({});

    rig.store.release();
    await rig.service.start();
    await rig.store.settle();

    expect(rig.store.earlySaves).toEqual([]);
    expect(rig.audit.filter((line) => line.includes("write failed"))).toEqual([]);
    expect(rig.service.signers().pi?.node).toBe("pi");
    expect(Object.keys(rig.store.signers())).toEqual(["pi"]);
  });

  test("a host removed before the load ended leaves the cache and the store after it", async () => {
    const nodes: Record<string, FakeNode> = { pi: { signers: { node: "pi", authentik: true, devices: [] } } };
    const rig = await slowRig(nodes);
    rig.bus.publish("host.removed", { host: "pi" });
    await settleTicks();

    expect(rig.store.earlySaves).toEqual([]);

    delete nodes.pi;
    rig.store.release();
    await rig.service.start();
    await rig.store.settle();

    expect(rig.store.earlySaves).toEqual([]);
    expect(rig.audit.filter((line) => line.includes("write failed"))).toEqual([]);
    expect(rig.service.signers()).toEqual({});
  });
});

describe("SudoChangeService overview", () => {
  test("gives the devices, the changes without their ticket and the signers without their time", async () => {
    const rig = await setup({
      local: { signers: { node: "aihub", authentik: false, devices: [{ kid: "d-1" }] } },
      pi: { signers: "none" },
    });
    const record = await rig.service.beginAdd(addInput, "ann");
    const ticket = ticketFor(record);
    await rig.approve(record, ticket);

    const overview = rig.service.overview();
    expect(JSON.stringify(overview)).not.toContain(ticket);
    expect(overview.changes).toHaveLength(1);
    expect(overview.changes[0]).not.toHaveProperty("ticket");
    // The nonce is the request that a device signs: it stays in the change.
    expect(overview.changes[0]).toMatchObject({
      id: record.id,
      nonce: record.nonce,
      state: "approved",
      fingerprint: fingerprint(KEY),
    });
    expect(overview.changes[0]?.shortFingerprint).toBe(shortFingerprint(fingerprint(KEY)));
    expect(overview.devices.map((device) => device.kid)).toEqual([KID]);
    expect(overview.nodes).toEqual({ local: { authentik: false, devices: 1, kids: ["d-1"], node: "aihub" }, pi: null });
  });

  test("a ticket for an id that the hub does not know is an unknown change", async () => {
    const rig = await setup({ local: { signers: { node: "aihub", authentik: true, devices: [] } } });
    expect(await rig.service.approve("nope", ticketFor({ nonce: "N" }))).toEqual({
      ok: false,
      error: "unknown change",
    });
  });

  test("lists the devices that nodes report but the hub has not enrolled as pinned on the node", async () => {
    const pinned = { kid: "d-00000000000000aa", name: "Old phone", approver: "ann", fingerprint: "ab".repeat(32) };
    const rig = await setup({
      local: { signers: { node: "aihub", authentik: true, devices: [pinned, { kid: KID, name: "Pixel" }] } },
      pi: { signers: { node: "pi", authentik: true, devices: [{ ...pinned, name: "Old phone on pi" }] } },
      win: { signers: { node: "win", authentik: true, devices: [] } },
    });
    const record = await rig.service.beginAdd(addInput, "ann");
    await rig.approve(record);

    const overview = rig.service.overview();
    // The enrolled device is not listed again; the pinned one is listed once, with each node that holds it.
    expect(overview.devices.map((device) => device.kid)).toEqual([KID]);
    expect(overview.pinned).toEqual([
      {
        kid: pinned.kid,
        name: "Old phone",
        approver: "ann",
        fingerprint: pinned.fingerprint,
        hosts: ["local", "pi"],
      },
    ]);
    // The node summary keeps the names, never a key, and the overview of the nodes stays as it was.
    expect(JSON.stringify(rig.service.signers())).not.toContain('"key"');
    expect(overview.nodes.pi).toEqual({ authentik: true, devices: 1, kids: [pinned.kid], node: "pi" });
  });

  test("a device whose removal every node refused is listed as pinned again", async () => {
    const nodes: Record<string, FakeNode> = {
      pi: {
        signers: {
          node: "pi",
          authentik: true,
          devices: [{ kid: KID, name: "Pixel", approver: "alice", fingerprint: "f" }],
        },
        apply: { error: "ticket: request is expired", refused: true },
      },
    };
    const rig = await setup(nodes);
    const add = await rig.service.beginAdd(addInput, "alice");
    nodes.pi.apply = { result: "already" };
    await rig.approve(add);
    nodes.pi.apply = { error: "ticket: request is expired", refused: true };
    const removal = await rig.service.beginRemove(KID, "alice");
    await rig.approve(removal);

    const overview = rig.service.overview();
    expect(overview.devices).toEqual([]);
    expect(overview.pinned.map((device) => device.kid)).toEqual([KID]);
  });

  test("refuses a removal (409) when every node would be left with no signer", async () => {
    const only = { kid: KID, name: "Pixel", approver: "alice", fingerprint: "f" };
    const rig = await setup({
      pi: { signers: { node: "pi", authentik: false, devices: [only] } },
      win: { signers: { node: "win", authentik: false, devices: [only] } },
    });
    const failure = await failureOf(rig.service.beginRemove(KID, "alice"));

    expect(failure).toBeInstanceOf(ChangeRefused);
    expect((failure as ChangeRefused).conflict).toBe(true);
    expect(failure?.message).toBe("the removal would leave pi, win with no signer");
    expect(rig.service.changes()).toEqual([]);
  });

  test("a removal begins on every node when only some nodes would be left with no signer", async () => {
    // A lost phone must still be revoked on the other nodes. The stranded node refuses the removal itself.
    const only = { kid: KID, name: "Pixel", approver: "alice", fingerprint: "f" };
    const rig = await setup({
      pi: { signers: { node: "pi", authentik: false, devices: [only] } },
      win: { signers: { node: "win", authentik: true, devices: [only] } },
    });

    expect((await rig.service.beginRemove(KID, "alice")).nodes).toEqual(["pi", "win"]);
  });

  test("a removal is not refused when the node has another signer or its device ids are unknown", async () => {
    const one = { kid: KID, name: "Pixel", approver: "alice", fingerprint: "f" };
    const two = { kid: "d-00000000000000aa", name: "Old", approver: "alice", fingerprint: "e" };
    const rig = await setup({
      pi: { signers: { node: "pi", authentik: false, devices: [one, two] } },
      win: { signers: { node: "win", authentik: false, devices: [two] } },
    });
    expect((await rig.service.beginRemove(KID, "alice")).nodes).toEqual(["pi", "win"]);
  });

  test("a removal is not refused for a node whose device ids an older hub did not store", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "sudo-changes-"));
    const dir = path.join(folder, "sudo");
    const seed = new SudoDeviceStore(dir, () => NOW);
    await seed.load();
    await seed.saveSigners({ pi: { authentik: false, devices: 1, node: "pi", seenAt: NOW } });
    // The node is offline, so the hub keeps the stored summary, which has no kids: it cannot judge, the node decides.
    const rig = await setup({ pi: { offline: true } }, dir);

    expect((await rig.service.beginRemove(KID, "alice")).nodes).toEqual(["pi"]);
  });

  test("a removal has no fingerprint", async () => {
    const rig = await setup({ local: { signers: { node: "aihub", authentik: true, devices: [] } } });
    await rig.service.beginRemove(KID, "ann");

    const [change] = rig.service.overview().changes;
    expect(change).toMatchObject({ op: "device-remove", device: { kid: KID } });
    expect(change).not.toHaveProperty("fingerprint");
  });
});

describe("SudoChangeService catch-up of a node that got sudo devices later", () => {
  const PIXEL = { kid: KID, name: "Pixel", approver: "alice", fingerprint: fingerprint(publicKeyOf(KEY)) };

  /** A hub where `pi` took the add of the Pixel, and `win` had no sudo then. */
  async function enrolledRig() {
    const nodes: Record<string, FakeNode> = {
      pi: { signers: { node: "pi", authentik: true, devices: [] } },
      win: { signers: "none" },
    };
    const rig = await setup(nodes);
    await rig.approve(await rig.service.beginAdd(addInput, "alice"));
    nodes.pi.signers = { node: "pi", authentik: true, devices: [PIXEL] };
    rig.bus.publish("host.online", { host: "pi" });
    await rig.flush();

    return { rig, nodes };
  }

  /** `win` comes online with sudo, with these signers. */
  async function winOnline(
    context: Awaited<ReturnType<typeof enrolledRig>>,
    signers = { node: "win", authentik: true, devices: [] as unknown[] },
  ) {
    context.nodes.win.signers = signers;
    context.rig.bus.publish("host.online", { host: "win" });
    await context.rig.flush();
  }

  const catchUps = (rig: Awaited<ReturnType<typeof setup>>) =>
    rig.service.changes().filter((record) => record.by === CATCH_UP_BY);

  test("the hub begins an add of the enrolled device for only the node that misses it, with a push", async () => {
    const context = await enrolledRig();
    expect(catchUps(context.rig)).toEqual([]);
    await winOnline(context);

    const [change] = catchUps(context.rig);
    expect(change).toMatchObject({ op: "device-add", state: "pending", nodes: ["win"], hosts: { win: "win" } });
    expect(change.device).toMatchObject({ kid: KID, name: "Pixel", approver: "alice", key: KEY });
    expect(context.rig.pushes.at(-1)).toMatchObject({ title: "Sudo device change", changeId: change.id });
    expect(context.rig.service.overview().missing).toEqual([]);
  });

  test("the overview lists a node that misses a device and the hub has not asked for", async () => {
    const context = await enrolledRig();
    await winOnline(context);
    const [change] = catchUps(context.rig);
    await context.rig.service.deny(change.id, "alice");

    expect(context.rig.service.overview().missing).toEqual([{ kid: KID, hosts: ["win"], unapprovable: [] }]);
  });

  test("a denied catch-up is not begun again, but the owner can still begin it", async () => {
    const context = await enrolledRig();
    await winOnline(context);
    await context.rig.service.deny(catchUps(context.rig)[0].id, "alice");
    context.rig.bus.publish("host.online", { host: "win" });
    await context.rig.flush();

    expect(catchUps(context.rig).map((record) => record.state)).toEqual(["denied"]);
    expect(context.rig.store.declined()).toEqual({ [KID]: ["win"] });
    const manual = await context.rig.service.beginCatchUp(KID, "alice");
    expect(manual).toMatchObject({ by: "alice", nodes: ["win"] });
  });

  test("a catch-up that nobody answers counts as turned down when it expires", async () => {
    const context = await enrolledRig();
    await winOnline(context);
    await context.rig.advance(2 * DAY_MS);
    context.rig.bus.publish("host.online", { host: "win" });
    await context.rig.flush();

    expect(catchUps(context.rig).map((record) => record.state)).toEqual(["expired"]);
    expect(context.rig.store.declined()).toEqual({ [KID]: ["win"] });
  });

  test("a node with no signer that could approve the add gets no catch-up and is listed as unapprovable", async () => {
    const context = await enrolledRig();
    await winOnline(context, { node: "win", authentik: false, devices: [] });

    expect(catchUps(context.rig)).toEqual([]);
    expect(context.rig.service.overview().missing).toEqual([{ kid: KID, hosts: [], unapprovable: ["win"] }]);
    expect(await refusalOf(context.rig.service.beginCatchUp(KID, "alice"))).toBe(
      "no node that can approve it misses this device",
    );
  });

  test("a node that trusts another device can be caught up without authentik", async () => {
    const other = { kid: "d-00000000000000aa", name: "Old", approver: "alice", fingerprint: "e" };
    const context = await enrolledRig();
    await winOnline(context, { node: "win", authentik: false, devices: [other] });

    expect(catchUps(context.rig)).toMatchObject([{ nodes: ["win"] }]);
  });

  test("a node that still waits for the approved add gets no second add", async () => {
    const nodes: Record<string, FakeNode> = {
      pi: { signers: { node: "pi", authentik: true, devices: [] } },
      win: { signers: { node: "win", authentik: true, devices: [] }, applyStatus: 503, apply: { error: "busy" } },
    };
    const rig = await setup(nodes);
    await rig.approve(await rig.service.beginAdd(addInput, "alice"));
    nodes.pi.signers = { node: "pi", authentik: true, devices: [PIXEL] };
    rig.bus.publish("host.online", { host: "pi" });
    rig.bus.publish("host.online", { host: "win" });
    await rig.flush();

    expect(catchUps(rig)).toEqual([]);
    expect(rig.service.overview().missing).toEqual([]);
  });

  test("the owner's catch-up is refused for a device that the hub has not added", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });

    expect(await refusalOf(rig.service.beginCatchUp(KID, "alice"))).toBe("the hub has not added this device");
  });

  test("a removed device forgets its turned-down catch-ups", async () => {
    const context = await enrolledRig();
    await winOnline(context);
    await context.rig.service.deny(catchUps(context.rig)[0].id, "alice");
    await context.rig.approve(await context.rig.service.beginRemove(KID, "alice"));

    expect(context.rig.store.declined()).toEqual({});
  });
});
