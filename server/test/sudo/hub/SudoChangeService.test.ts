import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HostClient } from "../../../src/hosts";
import { canonicalChange, deviceId, fingerprint } from "../../../src/sudo/hub/change";
import type { ChangeRequest } from "../../../src/sudo/hub/change";
import { ChangeRefused, SudoChangeService } from "../../../src/sudo/hub/SudoChangeService";
import { SudoDeviceStore } from "../../../src/sudo/hub/SudoDeviceStore";
import type { ChangeRecord, EnrolledDevice } from "../../../src/sudo/hub/SudoDeviceStore";
import { testHubBus } from "../../hubbus";

const NOW = 1_800_000_000_000;
const DAY_MS = 86_400_000;
const TICKET = "aaa.bbb.ccc";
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
  signers?: { node: string; authentik: boolean; devices: unknown[] } | "none";
  apply?: { result: "applied" | "already" } | { error: string };
  applyStatus?: number;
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

function fakeClient(host: string, nodes: Record<string, FakeNode>, calls: Call[]): HostClient {
  return {
    call: (method, callPath, options) => {
      const node = nodes[host];
      calls.push({ host, method, path: callPath, json: options?.json });
      if (node.offline) return Promise.reject(new Error("unreachable"));

      if (callPath === "/api/sudo/signers") {
        return Promise.resolve(
          node.signers === "none" || !node.signers
            ? { status: 404, body: { error: "no signers" } }
            : { status: 200, body: node.signers },
        );
      }

      return Promise.resolve({ status: node.applyStatus ?? 200, body: node.apply ?? { result: "applied" } });
    },
    stream: () => Promise.reject(new Error("no stream")),
  };
}

async function setup(nodes: Record<string, FakeNode>) {
  const folder = await mkdtemp(path.join(tmpdir(), "sudo-changes-"));
  let now = NOW;
  const calls: Call[] = [];
  const audit: string[] = [];
  const added: { id: string; nonce: string; exp: number }[] = [];
  const ended: string[] = [];
  const timers: { fn: () => void; at: number; cleared: boolean }[] = [];
  const dir = path.join(folder, "sudo");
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

  const flush = async () => {
    for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve));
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

  return { service, store, bus, calls, audit, added, ended, timers, advance, flush, off, applies, dir };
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
      local: { signers: { node: "aihub", authentik: true, devices: [{}] } },
      pi: { signers: "none" },
    });

    expect(rig.service.signers()).toEqual({ local: { authentik: true, devices: 1, node: "aihub" }, pi: null });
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

    expect(rig.service.signers()).toEqual({ pi: { authentik: false, devices: 0, node: "pi" } });
  });

  test("a removed host leaves the cache", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    rig.bus.publish("host.removed", { host: "pi" });

    expect(rig.service.signers()).toEqual({});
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

  test("refuses a second change of a device while one waits, and an add of an enrolled device", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const first = await rig.service.beginAdd(addInput, "alice");

    expect(await refusalOf(rig.service.beginRemove(KID, "alice"))).toBe("a change of this device waits for approval");
    await rig.service.approve(first.id, TICKET);
    expect(await refusalOf(rig.service.beginAdd(addInput, "alice"))).toBe("the device is already enrolled");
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

describe("SudoChangeService delivery", () => {
  test("an approved add goes to every node, and the device is enrolled once a node has it", async () => {
    const rig = await setup({
      local: { signers: { node: "aihub", authentik: true, devices: [] } },
      kir: { signers: { node: "kirhub", authentik: true, devices: [] }, apply: { result: "already" } },
    });
    const change = await rig.service.beginAdd(addInput, "alice");

    expect(await rig.service.approve(change.id, TICKET)).toEqual({ ok: true });
    expect(rig.applies().map((call) => [call.host, call.json])).toEqual([
      ["local", { ticket: TICKET }],
      ["kir", { ticket: TICKET }],
    ]);
    expect(rig.store.change(change.id)).toMatchObject({
      state: "approved",
      ticket: TICKET,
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
    await rig.service.approve(change.id, TICKET);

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
    await rig.service.approve(change.id, TICKET);
    nodes.pi.offline = false;
    await rig.advance(60_000);

    expect(rig.store.change(change.id)?.perNode).toEqual({ pi: "applied" });
  });

  test("a node that is offline until the end of the change shows expired", async () => {
    const nodes: Record<string, FakeNode> = { pi: { signers: { node: "pi", authentik: true, devices: [] } } };
    const rig = await setup(nodes);
    const change = await rig.service.beginAdd(addInput, "alice");
    nodes.pi.offline = true;
    await rig.service.approve(change.id, TICKET);

    for (let minutes = 0; minutes < 24 * 60 + 1; minutes += 60) await rig.advance(3_600_000);

    expect(rig.store.change(change.id)?.perNode).toEqual({ pi: "expired" });
    expect(rig.service.devices()).toEqual([]);

    nodes.pi.offline = false;
    const before = rig.applies().length;
    rig.bus.publish("host.online", { host: "pi" });
    await rig.flush();
    expect(rig.applies().length).toBe(before);
  });

  test("a refusal is recorded and not retried", async () => {
    const nodes: Record<string, FakeNode> = {
      pi: { signers: { node: "pi", authentik: true, devices: [] }, apply: { error: "ticket expired" } },
    };
    const rig = await setup(nodes);
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.service.approve(change.id, TICKET);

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
    await rig.service.approve(change.id, TICKET);

    expect(rig.store.change(change.id)?.perNode).toEqual({ pi: { refused: "ticket must be a signed token" } });
  });

  test("an approved removal takes the device out at once", async () => {
    const nodes: Record<string, FakeNode> = { pi: { signers: { node: "pi", authentik: true, devices: [] } } };
    const rig = await setup(nodes);
    const add = await rig.service.beginAdd(addInput, "alice");
    await rig.service.approve(add.id, TICKET);
    const removal = await rig.service.beginRemove(KID, "alice");
    nodes.pi.offline = true;

    expect(removal).toMatchObject({ op: "device-remove", device: { kid: KID }, nodes: ["pi"] });
    await rig.service.approve(removal.id, "ddd.eee.fff");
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
    expect(await rig.service.approve(change.id, TICKET)).toEqual({ ok: false, error: "unknown or finished change" });
    expect(await rig.service.deny(change.id, "alice")).toBe(false);
    expect(rig.applies()).toEqual([]);
  });

  test("a second approval of a finished change is refused", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.service.approve(change.id, TICKET);

    expect(await rig.service.approve(change.id, "ggg.hhh.iii")).toEqual({
      ok: false,
      error: "unknown or finished change",
    });
    expect(rig.store.change(change.id)?.ticket).toBe(TICKET);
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

  test("a pending change expires at its end", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");
    for (let hours = 0; hours < 25; hours++) await rig.advance(3_600_000);

    expect(rig.store.change(change.id)?.state).toBe("expired");
    expect(rig.ended).toEqual([change.id]);
    expect(await rig.service.approve(change.id, TICKET)).toEqual({ ok: false, error: "unknown or finished change" });
  });

  test("a change can still be approved just before its end", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.advance(DAY_MS - 1);

    expect(await rig.service.approve(change.id, TICKET)).toEqual({ ok: true });
  });
});

describe("SudoChangeService store and stop", () => {
  test("the store holds no field named like a secret", async () => {
    const rig = await setup({ pi: { signers: { node: "pi", authentik: true, devices: [] } } });
    const change = await rig.service.beginAdd(addInput, "alice");
    await rig.service.approve(change.id, TICKET);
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
