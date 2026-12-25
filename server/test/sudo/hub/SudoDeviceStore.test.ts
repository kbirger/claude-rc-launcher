import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SudoDeviceStore } from "../../../src/sudo/hub/SudoDeviceStore";
import type { ChangeRecord, EnrolledDevice } from "../../../src/sudo/hub/SudoDeviceStore";

// eslint-disable-next-line id-length -- `x` and `y` are the member names that the JWK format defines
const KEY = { crv: "P-256", kty: "EC", x: "AQEB", y: "AgIC" } as const;
const DEVICE: EnrolledDevice = {
  kid: "d-0123456789abcdef",
  name: "Pixel",
  approver: "alice",
  key: KEY,
  fingerprint: "0123456789abcdef",
  addedAt: 1,
};

function record(id: string, exp = 2_000_000_000): ChangeRecord {
  return {
    id,
    op: "device-remove",
    device: { kid: DEVICE.kid },
    nodes: ["n1"],
    hosts: { h1: "n1" },
    nonce: "abc",
    exp,
    createdAt: 1,
    by: "alice",
    state: "pending",
    perNode: { h1: "waiting" },
  };
}

let folder: string | undefined;

async function setup() {
  folder = await mkdtemp(path.join(tmpdir(), "sudo-store-"));
  const dir = path.join(folder, "sudo");

  return { dir, file: path.join(dir, "devices.json"), store: new SudoDeviceStore(dir, () => 1_000) };
}

afterEach(async () => {
  if (folder) await rm(folder, { recursive: true, force: true });
  folder = undefined;
});

describe("SudoDeviceStore", () => {
  test("starts empty when there is no file", async () => {
    const { store } = await setup();
    await store.load();

    expect(store.devices()).toEqual([]);
    expect(store.changes()).toEqual([]);
  });

  test("writes devices.json with mode 600 in a folder with mode 700", async () => {
    const { store, dir, file } = await setup();
    await store.load();
    await store.saveDevice(DEVICE);

    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  test("a second store reads what the first wrote", async () => {
    const { store, dir } = await setup();
    await store.load();
    await store.saveDevice(DEVICE);
    await store.saveChange(record("c1"));

    const again = new SudoDeviceStore(dir, () => 1_000);
    await again.load();

    expect(again.devices()).toEqual([DEVICE]);
    expect(again.change("c1")).toEqual(record("c1"));
  });

  test("a device with the same kid replaces the old one, and a removal takes it out", async () => {
    const { store } = await setup();
    await store.load();
    await store.saveDevice(DEVICE);
    await store.saveDevice({ ...DEVICE, name: "New" });

    expect(store.devices().map((device) => device.name)).toEqual(["New"]);
    await store.removeDevice(DEVICE.kid);
    expect(store.devices()).toEqual([]);
  });

  test("the lists are copies", async () => {
    const { store } = await setup();
    await store.load();
    await store.saveChange(record("c1"));
    const [copy] = store.changes();
    copy.state = "denied";

    expect(store.change("c1")?.state).toBe("pending");
  });

  test("drops a change a week after its end", async () => {
    const { store } = await setup();
    await store.load();
    await store.saveChange(record("old", 1_000 / 1000 - 8 * 86_400));
    await store.saveChange(record("new"));

    expect(store.changes().map((change) => change.id)).toEqual(["new"]);
  });

  test("a broken file stops the load with a message", async () => {
    const { store, dir, file } = await setup();
    await mkdir(dir, { recursive: true });
    await writeFile(file, "{not json");

    const messageOf = (promise: Promise<void>) =>
      promise.then(
        () => "",
        (error: unknown) => (error as Error).message,
      );

    expect(await messageOf(store.load())).toContain("devices.json");
    expect(await messageOf(store.saveDevice(DEVICE))).toContain("was not read");
    expect(await readFile(file, "utf8")).toBe("{not json");
  });

  test("keeps the turned-down catch-ups of a device across a reload, once per host, until the device goes", async () => {
    const { store, dir } = await setup();
    await store.load();
    await store.saveDevice(DEVICE);
    await store.saveDeclined(DEVICE.kid, ["win"]);
    await store.saveDeclined(DEVICE.kid, ["win", "pi"]);
    const again = new SudoDeviceStore(dir, () => 1_000);
    await again.load();

    expect(again.declined()).toEqual({ [DEVICE.kid]: ["win", "pi"] });
    await again.removeDevice(DEVICE.kid);
    expect(again.declined()).toEqual({});
  });

  test("a file from before the turned-down catch-ups has none", async () => {
    const { store, dir, file } = await setup();
    await mkdir(dir, { recursive: true });
    await writeFile(file, JSON.stringify({ devices: [], changes: [] }));
    await store.load();

    expect(store.declined()).toEqual({});
  });
});
