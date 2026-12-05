import { describe, expect, test } from "bun:test";
import type { Flags } from "../src/args";
import { HubError } from "../src/hub";
import type { HubClient } from "../src/hub";
import { sshTargetAdd, SSH_TARGET_USAGE } from "../src/sshtarget";
import { rejection } from "./support";

const HUB = "https://hub.example/";
const FP = "SHA256:abcDEF123";
const RSA = "ssh-rsa AAAArsa";
const ED = "ssh-ed25519 AAAAed";
const BASE = "/cli/api/ssh";
const TARGET = `${BASE}/targets/nas`;
const DRAFT = ". The target nas stays in draft on the hub";

type Route = unknown;

interface Rig {
  calls: string[];
  bodies: Record<string, unknown>;
  out: string[];
  prompts: string[];
  run: (flags: Flags, id?: string) => Promise<void>;
}

const external: Flags = {
  type: "linux",
  address: "nas.lan",
  account: "backup",
  node: "pi,vm",
  identity: "/k/id",
  fingerprint: FP,
};
const managed: Flags = { type: "linux", account: "backup", node: "pi", managed: "nas-host" };

function rig(
  routes: Record<string, Route> = {},
  options: { method?: "prf" | "passphrase"; secrets?: string[]; answers?: string[]; failOn?: string } = {},
): Rig {
  const calls: string[] = [];
  const bodies: Record<string, unknown> = {};
  const out: string[] = [];
  const prompts: string[] = [];
  const secrets = [...(options.secrets ?? ["horse", "horse"])];
  const answers = [...(options.answers ?? [])];

  const base: Record<string, Route> = {
    [`GET ${BASE}/status`]: { setUp: true, method: options.method ?? "passphrase" },
    [`POST ${BASE}/targets`]: { id: "nas" },
    [`POST ${TARGET}/key`]: { fingerprint: FP },
    [`POST ${TARGET}/scan`]: { keys: [{ line: ED, fingerprint: FP }] },
    [`POST ${TARGET}/pin`]: {},
    [`POST ${TARGET}/pin-managed`]: { keys: [{ line: ED, fingerprint: FP }] },
    [`POST ${TARGET}/authorize`]: {},
    [`GET ${TARGET}`]: { state: "ready", hostKey: ED, keyFingerprint: FP },
    [`GET ${TARGET}/provision`]: { shell: "sh", script: "echo\n" },
    [`POST ${TARGET}/test`]: { ok: true },
    ...routes,
  };

  const hub = {
    request: (method: string, path: string, body?: unknown) => {
      const key = `${method} ${path}`;
      calls.push(key);
      bodies[key] = body;
      if (options.failOn === key) return Promise.reject(new HubError("hub said no", 500, undefined));
      return Promise.resolve(base[key]);
    },
  } as unknown as HubClient;

  const run = (flags: Flags, id = "nas") =>
    sshTargetAdd({
      id,
      flags,
      hub,
      hubUrl: HUB,
      readLine: (prompt) => {
        prompts.push(prompt);
        return Promise.resolve(answers.shift() ?? "");
      },
      readSecret: () => Promise.resolve(secrets.shift() ?? ""),
      runLocal: () => Promise.resolve({ code: 0, stderr: "" }),
      out: (line) => out.push(line),
      sleep: () => Promise.resolve(),
    });

  return { calls, bodies, out, prompts, run };
}

const usage = (reason: string) => `${SSH_TARGET_USAGE}\n${reason}`;

describe("sshTargetAdd: checks before any call", () => {
  const cases: [string, Flags, string][] = [
    ["--managed with --identity", { ...managed, identity: "/k" }, usage("--managed does not take --identity")],
    ["an empty --identity", { ...external, identity: "" }, usage("--identity is empty")],
    ["no --type", { ...external, type: undefined }, SSH_TARGET_USAGE],
    ["an external add without --address", { ...external, address: undefined }, SSH_TARGET_USAGE],
    [
      "an unknown type",
      { ...external, type: "bsd" },
      usage("--type must be one of linux, windows, synology, dropbear"),
    ],
    ["a bad account", { ...external, account: "a b" }, usage("--account is not valid")],
    ["a bad address", { ...external, address: "-x" }, usage("--address is not valid")],
    ["a bad managed id", { ...managed, managed: "Bad Id!" }, usage("--managed is not a host id")],
    [
      "--provisioner with --managed",
      { ...managed, provisioner: true },
      usage("--provisioner does not work with --managed: a managed node keeps its own key file"),
    ],
    [
      "--provisioner with windows",
      { ...external, type: "windows", provisioner: true },
      usage("--provisioner does not work with a windows target: the script needs sh"),
    ],
    ["a bad node", { ...external, node: "pi,Bad Id!" }, usage("--node must list host ids")],
    ["an empty node name", { ...external, node: "pi," }, usage("--node must list host ids")],
    ["a port of 0", { ...external, port: "0" }, usage("--port must be a number from 1 to 65535")],
    ["a port too big", { ...external, port: "65536" }, usage("--port must be a number from 1 to 65535")],
    ["a port that is not a number", { ...external, port: "ssh" }, usage("--port must be a number from 1 to 65535")],
    ["a port with a fraction", { ...external, port: "22.5" }, usage("--port must be a number from 1 to 65535")],
  ];

  for (const [name, flags, message] of cases) {
    test(`${name} exits 1 and calls nothing`, async () => {
      const rg = rig();
      const error = await rejection(rg.run(flags));
      expect(error.message).toBe(message);
      expect(rg.calls).toEqual([]);
    });
  }
});

describe("sshTargetAdd: the id", () => {
  test("a bad id exits 1 and calls nothing", async () => {
    const rg = rig();
    const error = await rejection(rg.run(external, "Bad Id!"));
    expect(error.message).toBe(usage("the target id is not valid"));
    expect(rg.calls).toEqual([]);
  });
});

describe("sshTargetAdd: steps", () => {
  test("a hub that is not set up for SSH stops after the status", async () => {
    const rg = rig({ [`GET ${BASE}/status`]: { setUp: false } });
    const error = await rejection(rg.run(external));
    expect(error.message).toBe("SSH access is not set up on the hub");
    expect(rg.calls).toEqual([`GET ${BASE}/status`]);
  });

  test("a failure names the step, and says that the target stays in draft only after it was created", async () => {
    const early = rig({}, { failOn: `GET ${BASE}/status` });
    expect((await rejection(early.run(external))).message).toBe("reading the SSH status failed: hub said no");
    const create = rig({}, { failOn: `POST ${BASE}/targets` });
    expect((await rejection(create.run(external))).message).toBe("creating the target failed: hub said no");
    const key = rig({}, { failOn: `POST ${TARGET}/key` });
    expect((await rejection(key.run(external))).message).toBe(`creating the key failed: hub said no${DRAFT}`);
    const scan = rig({}, { failOn: `POST ${TARGET}/scan` });
    expect((await rejection(scan.run(external))).message).toBe(`scanning the host key failed: hub said no${DRAFT}`);
    const pin = rig({}, { failOn: `POST ${TARGET}/pin` });
    expect((await rejection(pin.run(external))).message).toBe(`pinning the host key failed: hub said no${DRAFT}`);
  });

  test("the create body has the port for an external target and none for a managed one without --port", async () => {
    const ext = rig();
    await ext.run(external);
    expect(ext.bodies[`POST ${BASE}/targets`]).toEqual({
      id: "nas",
      systemType: "linux",
      account: "backup",
      nodes: ["pi", "vm"],
      address: "nas.lan",
      port: 22,
    });
    const man = rig();
    await man.run(managed);
    expect(man.bodies[`POST ${BASE}/targets`]).toEqual({
      id: "nas",
      systemType: "linux",
      account: "backup",
      nodes: ["pi"],
      managedHost: "nas-host",
    });
    const withPort = rig();
    await withPort.run({ ...managed, port: "2222", "key-file": "authorized_keys2" });
    expect(withPort.bodies[`POST ${BASE}/targets`]).toEqual({
      id: "nas",
      systemType: "linux",
      account: "backup",
      nodes: ["pi"],
      managedHost: "nas-host",
      port: 2222,
      keyFile: "authorized_keys2",
    });
  });

  test("an empty passphrase stops the command, for the key and for the test", async () => {
    const first = rig({}, { secrets: [""] });
    const error = await rejection(first.run(external));
    expect(error.message).toBe(`reading the passphrase failed: no passphrase${DRAFT}`);
    const second = rig({}, { secrets: ["horse", ""] });
    const again = await rejection(second.run(external));
    expect(again.message).toBe(`reading the passphrase failed: no passphrase${DRAFT}`);
    expect(second.calls).not.toContain(`POST ${TARGET}/test`);
  });

  test("the passphrase goes to the hub as base64url", async () => {
    const rg = rig({}, { secrets: ["pass word", "pass word"] });
    await rg.run(external);
    const encoded = Buffer.from("pass word", "utf8").toString("base64url");
    expect(rg.bodies[`POST ${TARGET}/key`]).toEqual({ unlock: { method: "passphrase", secret: encoded } });
    expect(rg.bodies[`POST ${TARGET}/test`]).toEqual({ node: "pi", unlock: { method: "passphrase", secret: encoded } });
  });

  test("a scan without a key stops the command", async () => {
    const rg = rig({ [`POST ${TARGET}/scan`]: { keys: [] } });
    const error = await rejection(rg.run(external));
    expect(error.message).toBe(`scanning the host key failed: no key found${DRAFT}`);
  });

  test("a fingerprint that does not match lists what was scanned", async () => {
    const rg = rig({
      [`POST ${TARGET}/scan`]: {
        keys: [
          { line: RSA, fingerprint: "SHA256:one" },
          { line: ED, fingerprint: "SHA256:two" },
        ],
      },
    });
    const error = await rejection(rg.run(external));
    expect(error.message).toBe(
      `the host key does not match --fingerprint. Scanned: SHA256:one, SHA256:two. Nothing was pinned${DRAFT}`,
    );
  });

  test("without --fingerprint the ed25519 key is chosen, and the first key when there is none", async () => {
    const flags: Flags = { ...external };
    delete flags.fingerprint;
    const both = rig(
      {
        [`POST ${TARGET}/scan`]: {
          keys: [
            { line: RSA, fingerprint: "SHA256:one" },
            { line: ED, fingerprint: "SHA256:two" },
          ],
        },
      },
      { answers: ["y"] },
    );
    await both.run(flags);
    expect(both.bodies[`POST ${TARGET}/pin`]).toEqual({ hostKey: ED });
    expect(both.out).toContain("host key SHA256:one");
    expect(both.out).toContain("host key SHA256:two");
    const onlyRsa = rig(
      { [`POST ${TARGET}/scan`]: { keys: [{ line: RSA, fingerprint: "SHA256:one" }] } },
      { answers: ["yes"] },
    );
    await onlyRsa.run(flags);
    expect(onlyRsa.bodies[`POST ${TARGET}/pin`]).toEqual({ hostKey: RSA });
  });

  test("a host key that is not confirmed pins nothing", async () => {
    const flags: Flags = { ...external };
    delete flags.fingerprint;
    const rg = rig({}, { answers: ["no"] });
    const error = await rejection(rg.run(flags));
    expect(error.message).toBe(`the host key was not confirmed. Nothing was pinned${DRAFT}`);
  });

  test("a managed add prints its steps in order", async () => {
    const rg = rig();
    await rg.run(managed);
    expect(rg.out).toEqual([
      "target nas created",
      `key created (${FP})`,
      "host key pinned",
      "key installed",
      "test passed: nas is ready",
    ]);
    expect(rg.calls).toEqual([
      `GET ${BASE}/status`,
      `POST ${BASE}/targets`,
      `POST ${TARGET}/key`,
      `POST ${TARGET}/pin-managed`,
      `POST ${TARGET}/authorize`,
      `POST ${TARGET}/test`,
    ]);
  });

  test("a passkey add prints the links and asks for no secret", async () => {
    const rg = rig({}, { method: "prf", secrets: [] });
    await rg.run(managed);
    const link = "https://hub.example/settings/ssh?target=nas";
    expect(rg.out).toEqual([
      "target nas created",
      `open ${link} to unlock with your passkey`,
      `key created (${FP})`,
      "host key pinned",
      "key installed",
      `open ${link} to run the test with your passkey`,
      "test passed: nas is ready",
    ]);
  });

  test("a failed test says why and that the target stays in draft", async () => {
    const rg = rig({ [`POST ${TARGET}/test`]: { ok: false } });
    const error = await rejection(rg.run(managed));
    expect(error.message).toBe(`testing the target failed: the test did not pass${DRAFT}`);
    const named = rig({ [`POST ${TARGET}/test`]: { ok: false, error: "no route to host" } });
    expect((await rejection(named.run(managed))).message).toBe(`testing the target failed: no route to host${DRAFT}`);
  });

  test("--no-test ends the command after the install", async () => {
    const rg = rig();
    await rg.run({ ...managed, "no-test": true });
    expect(rg.out.at(-1)).toBe("key installed");
    expect(rg.calls).not.toContain(`POST ${TARGET}/test`);
  });
});
