import { beforeAll, describe, expect, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfig } from "../../server/src/config/parse";
import { ensureNodeCert } from "../../server/src/hosts/tls";
import { LINUX_CONFIG_DEFAULTS } from "../../server/src/platform/linux/config";
import { parseCli } from "../src/args";
import { ExitError } from "../src/creds";
import type { HubClient } from "../src/hub";
import { UNIT, nodeSetup, hostSys } from "../src/nodesetup";
import type { Sys } from "../src/nodesetup";
import { defined } from "./support";

const CONFIG = "/etc/claude-rc-launcher/config.toml";
const UNIT_PATH = "/etc/systemd/system/claude-rc-launcher.service";
const BIN = "/usr/local/bin/claude-rc-launcher";
const CERT = "/var/lib/claude-rc-launcher/node-cert.pem";
const KEY = Buffer.alloc(32, 7).toString("base64url");
const enrollment = { hub_keys: [{ public_key: KEY }] };
const ASSET = "claude-rc-launcher-linux-x64";
const RELEASE = "https://github.com/kbirger/claude-rc-launcher/releases";
const BINARY = new TextEncoder().encode("#!fake-binary");
const sha = (uint8Array: Uint8Array) => createHash("sha256").update(uint8Array).digest("hex");
const parse = (toml: string) =>
  parseConfig(Bun.TOML.parse(toml), { readFile: () => "x" }, { defaults: LINUX_CONFIG_DEFAULTS });

let certPem = "";
let fingerprint = "";
beforeAll(async () => {
  const nodeCert = await ensureNodeCert({
    dir: mkdtempSync(path.join(os.tmpdir(), "rc-setup-")),
    names: ["192.168.1.111"],
  });
  certPem = nodeCert.certPem;
  fingerprint = `sha256:${createHash("sha256").update(new X509Certificate(nodeCert.certPem).raw).digest("hex")}`;
});

/** Whether `args` are `timeout -k 5 <seconds> <BIN> <subcommand> ...`. */
const isBinCall = (args: string[], subcommand: string) =>
  args[0] === "timeout" && args[4] === BIN && args[5] === subcommand;

interface World {
  calls: string[];
  written: Map<string, string | Uint8Array>;
  fetched: string[];
  started: boolean;
}

function fake(
  options: {
    existing?: string[];
    active?: boolean;
    users?: string[];
    platform?: string;
    arch?: string;
    addresses?: string[];
    sums?: string;
    healthy?: boolean;
    root?: boolean;
    files?: Record<string, string>;
    /** The answer of `sudo timeout -k 5 20 <BIN> sshd-dropin install`. */
    dropin?: { code: number; stdout: string; stderr: string };
    /** The answer of `sudo timeout -k 5 60 <BIN> elevate install ...`. */
    elevate?: { code: number; stdout: string; stderr: string };
  } = {},
) {
  const world: World = { calls: [], written: new Map(), fetched: [], started: false };
  const existing = new Set(options.existing ?? []);
  let clock = 0;

  const sudoAnswer = (args: string[]) => {
    if (args[0] === "cat" && args[1] === CERT)
      return world.started ? { code: 0, stdout: certPem, stderr: "" } : { code: 1, stdout: "", stderr: "no such file" };
    if (isBinCall(args, "sshd-dropin"))
      return (
        options.dropin ?? {
          code: 0,
          stdout: "sshd reads .ssh/authorized_keys.claude-rc already. No change.\n",
          stderr: "",
        }
      );
    if (isBinCall(args, "elevate"))
      return options.elevate ?? { code: 0, stdout: "installed /etc/claude-rc/elevate.json (mode 644)\n", stderr: "" };
    if (args[0] === "journalctl") return { code: 0, stdout: "Nov 07 node[1]: startup failed: port in use", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };

  const sys: Sys = {
    platform: options.platform ?? "linux",
    arch: options.arch ?? "x64",
    isRoot: () => options.root ?? false,
    hasCommand: (name) => name !== "missing-cmd",
    localAddresses: () => options.addresses ?? ["127.0.0.1", "192.168.1.111"],
    exists: (file) => existing.has(file),
    run(args) {
      world.calls.push(`run ${args.join(" ")}`);
      if (args[0] === "systemctl" && args[1] === "is-active")
        return { code: options.active ? 0 : 3, stdout: options.active ? "active" : "inactive" };
      if (args[0] === "id") return { code: (options.users ?? ["kir"]).includes(args[2]) ? 0 : 1, stdout: "" };
      return { code: 0, stdout: "" };
    },
    sudo(args, input) {
      world.calls.push(`sudo ${args.join(" ")}`);
      if (args[0] === "tee") world.written.set(args[1], input ?? "");
      if (args[0] === "systemctl" && args[1] === "enable") world.started = true;
      return sudoAnswer(args);
    },
    readFile: (file) => new TextEncoder().encode(options.files?.[file] ?? ""),
    writeTemp(name, data) {
      const entry = `/tmp/fake/${name}`;
      world.written.set(entry, data);
      return entry;
    },
    removeTemp: (file) => void world.calls.push(`rm ${file}`),
    fetch: ((url: string | URL) => {
      const text = String(url);
      world.fetched.push(text);
      if (text === `${RELEASE}/latest/download/${ASSET}` || text === `${RELEASE}/download/v0.1.0/${ASSET}`)
        return Promise.resolve(new Response(BINARY));
      if (text.endsWith("/SHA256SUMS"))
        return Promise.resolve(
          new Response(options.sums ?? `${sha(BINARY)}  ${ASSET}\n${"0".repeat(64)}  claude-rc-linux-x64\n`),
        );

      if (/^https:\/\/[^/]+\/healthz$/.test(text)) {
        if (!world.started || options.healthy === false) return Promise.reject(new Error("ECONNREFUSED"));
        return Promise.resolve(Response.json({ ok: true }));
      }

      return Promise.resolve(new Response("not found", { status: 404 }));
    }) as unknown as typeof fetch,
    sleep: (ms) => Promise.resolve(void (clock += ms)),
    now: () => clock,
  };
  return { sys, world: world };
}

function fakeHub(fail?: string, enroll: unknown = enrollment) {
  const requests: { method: string; path: string; body?: unknown }[] = [];
  const hub = {
    request: (method: string, item: string, body?: unknown) => {
      requests.push({ method, path: item, body });
      if (item === "/cli/api/node-enrollment") return Promise.resolve(enroll);
      if (fail) return Promise.reject(new ExitError(fail, 1));
      return Promise.resolve({ id: "kirhub", source: "managed" });
    },
  } as unknown as HubClient;
  return { hub, requests };
}

const base = { hubUrl: "https://rc.example.com", flags: { listen: "192.168.1.111", name: "kirhub" } };

async function run(
  sys: Sys,
  hub: HubClient,
  flags: Record<string, unknown> = {},
  extra: { ask?: (question: string) => Promise<string>; isTerminal?: () => boolean } = {},
) {
  const out: string[] = [];

  await nodeSetup({
    ...base,
    flags: { ...base.flags, ...flags },
    hub,
    out: (line) => out.push(line),
    sys,
    ...extra,
  });
  return out;
}

const fails = async (promise: Promise<unknown>) =>
  (await promise.then(
    () => undefined,
    (entry: unknown) => entry,
  )) as ExitError | undefined;

describe("nodeSetup", () => {
  test("the happy path installs, starts and registers, in order", async () => {
    const { sys, world: world } = fake();
    const { hub, requests } = fakeHub();
    const out = await run(sys, hub, { roots: "/home/kir/p", "service-user": "kir" });
    const order = [
      "install -m 755 /tmp/fake/",
      "mv -f",
      "mkdir -p /etc/claude-rc-launcher",
      `tee ${CONFIG}`,
      `tee ${UNIT_PATH}`,
      "systemctl daemon-reload",
      "systemctl enable --now claude-rc-launcher",
    ];
    const sudoCalls = world.calls.filter((call) => call.startsWith("sudo ")).map((call) => call.slice(5));
    let at = -1;

    for (const step of order) {
      const position = sudoCalls.findIndex((sudoCall, idx) => idx > at && sudoCall.startsWith(step));
      expect([step, position > at]).toEqual([step, true]);
      at = position;
    }

    // The enrollment is fetched before any privileged call, and registration comes last.
    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "GET /cli/api/node-enrollment",
      "POST /cli/api/hosts",
    ]);
    expect(world.calls.findIndex((call) => call.startsWith("sudo "))).toBeGreaterThanOrEqual(0);
    expect(requests[1].body).toEqual({ id: "kirhub", name: "kirhub", url: "https://192.168.1.111:8443", fingerprint });
    expect(out.join("\n")).toContain(fingerprint);
    expect(out.join("\n")).toContain("claude-rc host remove kirhub");
  });

  test("the written config is a valid node config with the hub's values and the service user", async () => {
    const { sys, world: world } = fake();
    await run(sys, fakeHub().hub, { roots: "/home/kir/p", "service-user": "kir", names: "kirhub" });
    const cfg = parse(String(world.written.get(CONFIG)));
    expect(cfg).toMatchObject({
      mode: "node",
      name: "kirhub",
      port: 8443,
      host: "192.168.1.111",
      serviceUser: "kir",
      roots: ["/home/kir/p"],
    });
    expect(defined(cfg.node).tls.names).toEqual(["kirhub", "192.168.1.111"]);
    expect(defined(cfg.node).auth.hubKeys).toEqual([KEY]);
  });

  describe("the certificate covers the host in --url", () => {
    const namesOf = async (flags: Record<string, unknown>, addresses?: string[]) => {
      const { sys, world: world } = fake(addresses ? { addresses } : {});
      await run(sys, fakeHub().hub, flags);
      return defined(parse(String(world.written.get(CONFIG))).node).tls.names;
    };

    test("a DNS name in --url is added next to the listen address and --names", async () => {
      expect(await namesOf({ url: "https://node.lan:8443" })).toEqual(["192.168.1.111", "node.lan"]);
      expect(await namesOf({ url: "https://node.lan:8443", names: "kirhub" })).toEqual([
        "kirhub",
        "192.168.1.111",
        "node.lan",
      ]);
    });
    test("a wildcard listen needs no --names when --url names the host", async () => {
      expect(await namesOf({ listen: "0.0.0.0", url: "https://node.lan:8443" }, ["0.0.0.0"])).toEqual(["node.lan"]);
    });
    test("a wildcard listen with other --names still gets the --url host", async () => {
      expect(
        await namesOf({ listen: "0.0.0.0", url: "https://node.lan:8443", names: "10.0.0.5" }, ["0.0.0.0"]),
      ).toEqual(["10.0.0.5", "node.lan"]);
    });
    test("a host that is already listed is not added twice, whatever its case", async () => {
      expect(await namesOf({ url: "https://Node.LAN:8443", names: "node.lan" })).toEqual(["node.lan", "192.168.1.111"]);
      expect(await namesOf({ url: "https://192.168.1.111:8443" })).toEqual(["192.168.1.111"]);
    });
    test("an IPv6 address in --url is added without its brackets", async () => {
      expect(await namesOf({ url: "https://[fd00::1]:8443" })).toEqual(["192.168.1.111", "fd00::1"]);
    });
    test("an invalid --url still gives the --url error", async () => {
      expect((await fails(run(fake().sys, fakeHub().hub, { url: "not a url" })))?.message).toContain(
        "--url is not a valid URL",
      );
    });
  });

  test("the unit is the shipped unit", async () => {
    expect(UNIT).toBe(readFileSync(path.join(import.meta.dir, "../../deploy/claude-rc-launcher.service"), "utf8"));
    const { sys, world: world } = fake();
    await run(sys, fakeHub().hub);
    expect(world.written.get(UNIT_PATH)).toBe(UNIT);
  });

  test("the binary is downloaded from the release, checked against SHA256SUMS and installed under a temporary name", async () => {
    const { sys, world: world } = fake({ arch: "arm64", sums: `${sha(BINARY)}  claude-rc-launcher-linux-arm64\n` });
    const s2 = {
      ...sys,
      fetch: ((item: string) =>
        Promise.resolve(
          item.endsWith("linux-arm64") ? new Response(BINARY) : sys.fetch(item),
        )) as unknown as typeof fetch,
    };
    await run(s2, fakeHub().hub);
    expect(world.calls).toContain(`sudo install -m 755 /tmp/fake/claude-rc-launcher ${BIN}.new`);
    expect(world.calls).toContain(`sudo mv -f ${BIN}.new ${BIN}`);
    expect(world.calls.some((call) => call.startsWith("rm /tmp/fake/"))).toBe(true);
  });

  test("--release picks that release", async () => {
    const { sys, world: world } = fake();
    await run(sys, fakeHub().hub, { release: "v0.1.0" });
    expect(world.fetched).toContain(`${RELEASE}/download/v0.1.0/${ASSET}`);
  });

  test("a checksum mismatch stops before any change", async () => {
    const { sys, world: world } = fake({ sums: `${"1".repeat(64)}  ${ASSET}\n` });
    const exitError = await fails(run(sys, fakeHub().hub));
    expect(exitError?.message).toContain("checksum");
    expect(world.calls.filter((call) => call.startsWith("sudo "))).toEqual([]);
  });

  test("--binary installs that file and downloads nothing", async () => {
    const { sys, world: world } = fake({ files: { "/opt/build/claude-rc-launcher": "local-binary" } });
    await run(sys, fakeHub().hub, { binary: "/opt/build/claude-rc-launcher" });
    expect(world.fetched.filter((item) => item.includes("github.com"))).toEqual([]);
    expect(new TextDecoder().decode(world.written.get("/tmp/fake/claude-rc-launcher") as Uint8Array)).toBe(
      "local-binary",
    );
  });

  test("existing files or a running service are refused without --force, before any request", async () => {
    for (const item of [{ existing: [CONFIG] }, { existing: [UNIT_PATH] }, { active: true }]) {
      const { sys, world: world } = fake(item);
      const { hub, requests } = fakeHub();
      const exitError = await fails(run(sys, hub));
      expect(exitError?.message).toContain("--force");
      expect(requests).toHaveLength(0);
      expect(world.calls.filter((call) => call.startsWith("sudo "))).toEqual([]);
    }
  });

  test("--force keeps the old config and unit as .bak", async () => {
    const { sys, world: world } = fake({ existing: [CONFIG, UNIT_PATH], active: true });
    await run(sys, fakeHub().hub, { force: true });
    expect(world.calls).toContain(`sudo cp -p ${CONFIG} ${CONFIG}.bak`);
    expect(world.calls).toContain(`sudo cp -p ${UNIT_PATH} ${UNIT_PATH}.bak`);
  });

  test("checks that fail before any request: not linux, no systemctl, unsupported arch, foreign address, wildcard, unknown user", async () => {
    const cases: [string, Parameters<typeof fake>[0], Record<string, unknown>, string][] = [
      ["not linux", { platform: "darwin" }, {}, "Linux"],
      ["unsupported arch", { arch: "ia32" }, {}, "architecture"],
      ["foreign address", { addresses: ["10.0.0.5"] }, {}, "192.168.1.111"],
      ["wildcard without --url", { addresses: ["0.0.0.0"] }, { listen: "0.0.0.0" }, "--url"],
      ["unknown user", {}, { "service-user": "nobody-here" }, "nobody-here"],
    ];

    for (const [name, item, flags, text] of cases) {
      const { sys, world: world } = fake(item);
      const { hub, requests } = fakeHub();
      const exitError = await fails(run(sys, hub, flags));
      expect([name, exitError?.message.includes(text)]).toEqual([name, true]);
      expect(requests).toHaveLength(0);
      expect(world.calls.filter((call) => call.startsWith("sudo "))).toEqual([]);
    }

    const noSystemctl = fake();
    noSystemctl.sys.hasCommand = () => false;
    expect((await fails(run(noSystemctl.sys, fakeHub().hub)))?.message).toContain("systemctl");
  });

  test("an old hub (oidc, no hub_keys) or an empty hub_keys is refused before anything is written", async () => {
    for (const [name, enroll] of [
      ["old hub", { oidc: { issuer: "https://idp.example.com" } }],
      ["empty hub_keys", { hub_keys: [] }],
    ] as const) {
      const { sys, world: world } = fake();
      const { hub, requests } = fakeHub(undefined, enroll);
      const exitError = await fails(run(sys, hub));
      expect([name, exitError?.message]).toEqual([
        name,
        "the hub did not return a hub key. Upgrade the hub to a version that supports hub keys.",
      ]);
      expect(exitError?.code).toBe(1);
      expect(requests.map((request) => request.path)).toEqual(["/cli/api/node-enrollment"]);
      expect(world.calls.filter((call) => call.startsWith("sudo "))).toEqual([]);
      expect(world.written.size).toBe(0);
      expect(world.fetched).toEqual([]);
    }
  });

  test("a node that never becomes healthy prints the journal and does not register", async () => {
    const { sys } = fake({ healthy: false });
    const { hub, requests } = fakeHub();
    const exitError = await fails(run(sys, hub));
    expect(exitError?.message).toContain("did not become healthy");
    expect(exitError?.message).toContain("startup failed: port in use");
    expect(requests.map((request) => request.path)).toEqual(["/cli/api/node-enrollment"]);
  });

  test("a registration failure leaves the node running and prints the retry command", async () => {
    const { sys, world: world } = fake();
    const exitError = await fails(run(sys, fakeHub("host kirhub: rejected our credentials").hub));
    expect(exitError?.message).toContain("rejected our credentials");
    expect(exitError?.message).toContain(
      "claude-rc host add kirhub --url https://192.168.1.111:8443 --fingerprint " + fingerprint,
    );
    expect(world.calls.some((call) => call.includes("systemctl stop") || call.includes("systemctl disable"))).toBe(
      false,
    );
  });

  test("the host id comes from --id, else from --name, and a bad one is refused", async () => {
    const hub = fakeHub();
    await run(fake().sys, hub.hub, { id: "pi-1", name: "Pi One" });
    expect(hub.requests[1].body).toMatchObject({ id: "pi-1", name: "Pi One" });
    const harness = fakeHub();
    await run(fake().sys, harness.hub, { name: "Kir Hub!" });
    expect((harness.requests[1].body as { id: string }).id).toBe("kir-hub");
    expect((await fails(run(fake().sys, fakeHub().hub, { id: "Bad_Id" })))?.message).toContain("--id");
  });

  test("the real sys runs privileged commands directly as root, and passes input and output through", () => {
    if (process.getuid?.() !== 0) return;
    const result = hostSys.sudo(["cat"], "from stdin");
    expect(result).toMatchObject({ code: 0, stdout: "from stdin" });
    expect(hostSys.sudo(["false"]).code).not.toBe(0);
  });

  test("a missing claude for the service user is a warning, not an error", async () => {
    const { sys } = fake();
    const out = await run(sys, fakeHub().hub, { "service-user": "kir" });
    expect(out.join("\n")).toMatch(/warning: .*claude/);
  });

  test("a stray listen address in --url must be https", async () => {
    expect((await fails(run(fake().sys, fakeHub().hub, { url: "http://192.168.1.111:8443" })))?.message).toContain(
      "https",
    );
  });

  describe("the sshd drop-in", () => {
    const sudoCalls = (world: World) =>
      world.calls.filter((call) => call.startsWith("sudo ")).map((call) => call.slice(5));

    test("node setup installs the sshd drop-in after the binary", async () => {
      const { sys, world } = fake();
      const out = await run(sys, fakeHub().hub);
      const calls = sudoCalls(world);
      const moved = calls.indexOf(`mv -f ${BIN}.new ${BIN}`);
      const dropin = calls.indexOf(`timeout -k 5 20 ${BIN} sshd-dropin install`);
      const started = calls.indexOf("systemctl enable --now claude-rc-launcher");
      expect(moved).toBeGreaterThanOrEqual(0);
      expect(dropin).toBeGreaterThan(moved);
      expect(started).toBeGreaterThan(dropin);
      // The reload state of the launcher reaches the owner.
      expect(out).toContain("sshd reads .ssh/authorized_keys.claude-rc already. No change.");
    });

    test("node setup with --no-sshd runs no sshd-dropin call", async () => {
      const { sys, world } = fake();
      const out = await run(sys, fakeHub().hub, { "no-sshd": true });
      expect(sudoCalls(world).some((call) => call.includes("sshd-dropin"))).toBe(false);
      expect(out).toContain("skipped the sshd drop-in (--no-sshd)");
    });

    test("node setup warns and goes on when the drop-in fails", async () => {
      const { sys, world } = fake({
        dropin: { code: 1, stdout: "", stderr: "sshd is not installed on this machine. Nothing was changed.\n" },
      });
      const { hub, requests } = fakeHub();
      const out = await run(sys, hub);
      expect(out).toContain(
        "warning: the sshd drop-in was not installed: sshd is not installed on this machine. Nothing was changed. Run later: sudo claude-rc node sshd install",
      );
      expect(sudoCalls(world)).toContain("systemctl enable --now claude-rc-launcher");
      expect(requests.map((request) => request.path)).toEqual(["/cli/api/node-enrollment", "/cli/api/hosts"]);
      expect(out.join("\n")).toContain("registered host kirhub");
    });

    test("a drop-in call that hits the time limit warns and setup goes on", async () => {
      for (const code of [124, 137]) {
        const { sys, world } = fake({ dropin: { code, stdout: "", stderr: "" } });
        const { hub, requests } = fakeHub();
        const out = await run(sys, hub);
        expect(out).toContain(
          "warning: the sshd drop-in step did not end within 20 s (an older claude-rc-launcher has no sshd-dropin command and starts the server instead). Run later: sudo claude-rc node sshd install",
        );
        expect(sudoCalls(world)).toContain("systemctl enable --now claude-rc-launcher");
        expect(requests.map((request) => request.path)).toEqual(["/cli/api/node-enrollment", "/cli/api/hosts"]);
      }
    });

    test("without timeout on the machine the step is skipped with a warning", async () => {
      const { sys, world } = fake();
      sys.hasCommand = (name) => name !== "timeout";
      const out = await run(sys, fakeHub().hub);
      expect(sudoCalls(world).some((call) => call.includes("sshd-dropin"))).toBe(false);
      expect(out).toContain(
        "warning: the sshd drop-in was not installed: the timeout command was not found. Run later: sudo claude-rc node sshd install",
      );
      expect(sudoCalls(world)).toContain("systemctl enable --now claude-rc-launcher");
    });

    test("a failed drop-in without stderr names the exit code", async () => {
      const { sys } = fake({ dropin: { code: 127, stdout: "", stderr: "" } });
      const out = await run(sys, fakeHub().hub);
      expect(out).toContain(
        "warning: the sshd drop-in was not installed: exit code 127. Run later: sudo claude-rc node sshd install",
      );
    });
  });

  describe("sudo approval", () => {
    const sudoCalls = (world: World) =>
      world.calls.filter((call) => call.startsWith("sudo ")).map((call) => call.slice(5));
    const ELEVATE = `timeout -k 5 60 ${BIN} elevate install`;
    const issuer = "https://auth.example.com/application/o/claude-rc-sudo/";
    const sudoFlags = {
      sudo: true,
      "sudo-issuer": issuer,
      "sudo-client-id": "abc",
      "sudo-user": ["alice", "bob"],
      "sudo-approver": ["kir"],
      "sudo-key-fingerprint": "ab12",
    };

    test("--sudo calls elevate install through sys.sudo with every flag, after the sshd drop-in and before the start", async () => {
      const { sys, world } = fake();
      const out = await run(sys, fakeHub().hub, sudoFlags);
      const calls = sudoCalls(world);
      const expected = `${ELEVATE} --issuer ${issuer} --client-id abc --user alice --user bob --approver kir --key-fingerprint ab12`;
      expect(calls).toContain(expected);
      expect(calls.indexOf(expected)).toBeGreaterThan(calls.indexOf(`timeout -k 5 20 ${BIN} sshd-dropin install`));
      expect(calls.indexOf(expected)).toBeLessThan(calls.indexOf("systemctl enable --now claude-rc-launcher"));
      expect(out.join("\n")).toContain("registered host kirhub");
    });

    test("--sudo-key-file replaces the fingerprint", async () => {
      const { sys, world } = fake();
      const { "sudo-key-fingerprint": _unused, ...rest } = sudoFlags;
      await run(sys, fakeHub().hub, { ...rest, "sudo-key-file": "/root/key.jwk" });
      expect(sudoCalls(world)).toContain(
        `${ELEVATE} --issuer ${issuer} --client-id abc --user alice --user bob --approver kir --key-file /root/key.jwk`,
      );
    });

    test("without --sudo no elevate call runs", async () => {
      const { sys, world } = fake();
      await run(sys, fakeHub().hub);
      expect(sudoCalls(world).some((call) => call.includes("elevate"))).toBe(false);
    });

    describe("device signers", () => {
      const FP_A = "a".repeat(64);
      const FP_B = "b".repeat(64);
      const authentikOnly = Object.fromEntries(
        Object.entries(sudoFlags).filter(([name]) => !name.startsWith("sudo-issuer") && name !== "sudo-client-id"),
      );
      const deviceOnly = {
        sudo: true,
        "sudo-user": ["alice"],
        "sudo-device-key": ["/root/phone.jwk"],
        "sudo-device-fingerprint": [FP_A],
      };

      test("devices alone give --device-key and --device-fingerprint, and no authentik flag", async () => {
        const { sys, world } = fake();
        await run(sys, fakeHub().hub, { ...deviceOnly, "sudo-device-name": ["Phone"] });
        expect(sudoCalls(world)).toContain(
          `${ELEVATE} --user alice --device-key /root/phone.jwk --device-fingerprint ${FP_A} --device-name Phone`,
        );
      });

      test("authentik and two devices: each device keeps its own fingerprint and name", async () => {
        const { sys, world } = fake();
        await run(sys, fakeHub().hub, {
          ...sudoFlags,
          "sudo-device-key": ["/root/a.jwk", "/root/b.jwk"],
          "sudo-device-fingerprint": [FP_A, FP_B],
          "sudo-device-name": ["Phone", "Tablet"],
        });
        expect(sudoCalls(world)).toContain(
          `${ELEVATE} --issuer ${issuer} --client-id abc --user alice --user bob --approver kir --key-fingerprint ab12` +
            ` --device-key /root/a.jwk --device-fingerprint ${FP_A} --device-name Phone` +
            ` --device-key /root/b.jwk --device-fingerprint ${FP_B} --device-name Tablet`,
        );
      });

      test("a device flag count that does not match the keys stops before anything is installed", async () => {
        const { sys, world } = fake();
        const failure = await fails(
          run(sys, fakeHub().hub, { ...deviceOnly, "sudo-device-name": ["Phone", "Tablet"] }),
        );
        expect(failure?.message).toContain("--sudo-device-name");
        const missing = await fails(run(sys, fakeHub().hub, { ...deviceOnly, "sudo-device-fingerprint": [] }));
        expect(missing?.message).toContain("--sudo-device-fingerprint");
        expect(sudoCalls(world)).toEqual([]);
      });

      test("authentik flags given partly stop, also next to a device", async () => {
        const { sys, world } = fake();
        const failure = await fails(run(sys, fakeHub().hub, { ...deviceOnly, ...authentikOnly }));
        expect(failure?.message).toContain("--sudo needs --sudo-issuer");
        expect(sudoCalls(world)).toEqual([]);
      });

      test("no issuer and no device stops, and the message names both", async () => {
        const { sys } = fake();
        const failure = await fails(run(sys, fakeHub().hub, { sudo: true, "sudo-user": ["alice"] }));
        expect(failure?.message).toContain("--sudo-issuer");
        expect(failure?.message).toContain("--sudo-device-key");
      });

      test("a --sudo-device-* flag without --sudo stops", async () => {
        const { sys, world } = fake();
        const failure = await fails(run(sys, fakeHub().hub, { "sudo-device-key": ["/k"] }));
        expect(failure?.message).toContain("--sudo-device-key needs --sudo");
        expect(sudoCalls(world)).toEqual([]);
      });

      test("a --sudo-device-name without a key stops", async () => {
        const { sys } = fake();
        const failure = await fails(
          run(sys, fakeHub().hub, { sudo: true, "sudo-user": ["alice"], "sudo-device-name": ["x"] }),
        );
        expect(failure?.message).toContain("--sudo-device-name needs --sudo-device-key");
      });
    });

    test("a missing value stops before anything is installed", async () => {
      for (const missing of ["sudo-issuer", "sudo-client-id", "sudo-user", "sudo-approver"]) {
        const { sys, world } = fake();
        const flags = Object.fromEntries(Object.entries(sudoFlags).filter(([name]) => name !== missing));
        const failure = await fails(run(sys, fakeHub().hub, flags));
        expect(failure?.message).toContain(`--sudo needs --${missing}`);
        expect(sudoCalls(world)).toEqual([]);
      }
    });

    test("--sudo needs a key fingerprint or a key file, and not both", async () => {
      const { sys } = fake();
      const { "sudo-key-fingerprint": _unused, ...rest } = sudoFlags;
      expect((await fails(run(sys, fakeHub().hub, rest)))?.message).toContain(
        "--sudo needs --sudo-key-fingerprint or --sudo-key-file",
      );
      expect((await fails(run(sys, fakeHub().hub, { ...sudoFlags, "sudo-key-file": "/k" })))?.message).toContain(
        "not both",
      );
    });

    test("a --sudo-* flag without --sudo stops", async () => {
      const { sys, world } = fake();
      const failure = await fails(run(sys, fakeHub().hub, { "sudo-user": ["alice"] }));
      expect(failure?.message).toContain("--sudo-user needs --sudo");
      expect(sudoCalls(world)).toEqual([]);
    });

    test("a failed elevate install warns with the command to run later and setup goes on", async () => {
      const { sys, world } = fake({ elevate: { code: 1, stdout: "", stderr: "visudo refused the file\n" } });
      const { hub, requests } = fakeHub();
      const out = await run(sys, hub, sudoFlags);
      expect(out).toContain(
        `warning: sudo approval was not set up: visudo refused the file. Run later: sudo ${BIN} elevate install --issuer ${issuer} --client-id abc --user alice --user bob --approver kir --key-fingerprint ab12`,
      );
      expect(sudoCalls(world)).toContain("systemctl enable --now claude-rc-launcher");
      expect(requests.map((request) => request.path)).toEqual(["/cli/api/node-enrollment", "/cli/api/hosts"]);
    });

    test("without timeout on the machine the elevate step is skipped with a warning", async () => {
      const { sys, world } = fake();
      sys.hasCommand = (name) => name !== "timeout";
      const out = await run(sys, fakeHub().hub, sudoFlags);
      expect(sudoCalls(world).some((call) => call.includes("elevate"))).toBe(false);
      expect(out.join("\n")).toContain("warning: sudo approval was not set up: the timeout command was not found");
    });

    test("the Run later command quotes a value with a space", async () => {
      const { sys } = fake({ elevate: { code: 1, stdout: "", stderr: "no\n" } });
      const out = await run(sys, fakeHub().hub, { ...sudoFlags, "sudo-approver": ["Alex Smith", "it's"] });
      expect(out.join("\n")).toContain(`--approver 'Alex Smith' --approver 'it'\\''s' --key-fingerprint ab12`);
    });

    test("a value flag followed by another flag is a usage error", () => {
      for (const argv of [
        ["node", "setup", "--sudo-issuer", "--sudo"],
        ["node", "setup", "--sudo-user", "--sudo"],
      ])
        expect(() => parseCli(argv)).toThrow("argument is ambiguous");
    });
  });

  describe("--interactive", () => {
    const sudoCalls = (world: World) =>
      world.calls.filter((call) => call.startsWith("sudo ")).map((call) => call.slice(5));
    const issuer = "https://auth.example.com/application/o/claude-rc-sudo/";

    const answerWith = (answers: string[]) => {
      const asked: string[] = [];
      return {
        asked,
        ask: (question: string) => {
          asked.push(question.trim());
          return Promise.resolve(answers.shift() ?? "");
        },
        isTerminal: () => true,
      };
    };

    test("yes asks for the sudo values and runs elevate install with the answers", async () => {
      const { sys, world } = fake();
      const prompt = answerWith(["y", issuer, "abc", "alice bob", "kir", "ab12", "y"]);
      await run(sys, fakeHub().hub, { interactive: true }, prompt);
      expect(prompt.asked).toEqual([
        "Set up sudo approval on this node? [y/N]",
        "Issuer address of the sudo application:",
        "Client id of the sudo application:",
        "Session users on this node that may use sudo (names separated by spaces):",
        "authentik users who can approve (names separated by spaces):",
        "Key fingerprint that the authentik setup printed (empty to give a key file):",
        "If /etc/sudoers does not read /etc/sudoers.d, may the install add the include line? A backup is kept. [y/N]",
      ]);
      expect(sudoCalls(world)).toContain(
        `timeout -k 5 60 ${BIN} elevate install --issuer ${issuer} --client-id abc --user alice --user bob --approver kir --key-fingerprint ab12 --fix-sudoers`,
      );
    });

    test("--sudo-fix-sudoers without --sudo stops", async () => {
      const { sys, world } = fake();
      const failure = await fails(run(sys, fakeHub().hub, { "sudo-fix-sudoers": true }));
      expect(failure?.message).toBe("--sudo-fix-sudoers needs --sudo");
      expect(sudoCalls(world)).toEqual([]);
    });

    test("a no to the sudoers question passes no --fix-sudoers", async () => {
      const { sys, world } = fake();
      const prompt = answerWith(["y", issuer, "abc", "alice", "kir", "ab12", "n"]);
      await run(sys, fakeHub().hub, { interactive: true }, prompt);
      const call = sudoCalls(world).find((line) => line.includes("elevate install")) ?? "";
      expect(call).toContain("--key-fingerprint ab12");
      expect(call).not.toContain("--fix-sudoers");
    });

    test("an empty fingerprint asks for a key file", async () => {
      const { sys, world } = fake();
      const prompt = answerWith(["yes", issuer, "abc", "alice", "kir", "", "/root/key.jwk"]);
      await run(sys, fakeHub().hub, { interactive: true }, prompt);
      expect(sudoCalls(world).join("\n")).toContain("--key-file /root/key.jwk");
    });

    test("a flag that was given is not asked again", async () => {
      const { sys, world } = fake();
      const prompt = answerWith(["y", "alice", "kir"]);
      await run(
        sys,
        fakeHub().hub,
        {
          interactive: true,
          "sudo-issuer": issuer,
          "sudo-client-id": "abc",
          "sudo-key-fingerprint": "ab12",
          "sudo-fix-sudoers": true,
        },
        prompt,
      );
      expect(prompt.asked).toHaveLength(3);
      expect(sudoCalls(world).join("\n")).toContain("--user alice --approver kir --key-fingerprint ab12");
    });

    test("no runs no elevate call and asks nothing more", async () => {
      const { sys, world } = fake();
      const prompt = answerWith(["n"]);
      const out = await run(sys, fakeHub().hub, { interactive: true }, prompt);
      expect(prompt.asked).toEqual(["Set up sudo approval on this node? [y/N]"]);
      expect(sudoCalls(world).some((call) => call.includes("elevate"))).toBe(false);
      expect(out.join("\n")).toContain("registered host kirhub");
    });

    test("without a terminal it stops before anything changes", async () => {
      const { sys, world } = fake();
      const prompt = { ...answerWith(["y"]), isTerminal: () => false };
      const failure = await fails(run(sys, fakeHub().hub, { interactive: true }, prompt));
      expect(failure?.message).toBe("--interactive needs a terminal");
      expect(prompt.asked).toEqual([]);
      expect(sudoCalls(world)).toEqual([]);
    });
  });
});

describe("nodeSetup texts", () => {
  const failureOf = async (sysOptions: Parameters<typeof fake>[0], flags: Record<string, unknown> = {}) =>
    (await fails(run(fake(sysOptions).sys, fakeHub().hub, flags)))?.message;

  test("the checks name what is wrong", async () => {
    expect(await failureOf({ platform: "darwin" })).toBe(
      "node setup works on Linux with systemd only (this is darwin)",
    );
    expect(await failureOf({ arch: "ia32" })).toBe(
      "unsupported CPU architecture: ia32. Use --binary with a build for this machine",
    );
    expect(await failureOf({}, { listen: "0.0.0.0", names: "kirhub" })).toBe(
      "--url is required when --listen is a wildcard address: the https URL that the hub will use for this node",
    );
    expect(await failureOf({ addresses: ["10.0.0.5", "fe80::1"] })).toBe(
      "192.168.1.111 is not an address of this machine (its IPv4 addresses: 10.0.0.5)",
    );
    expect(await failureOf({}, { "service-user": "nobody-here" })).toBe(
      "the user nobody-here does not exist on this machine",
    );
  });

  test("the URL checks name the URL", async () => {
    expect(await failureOf({}, { url: "not a url" })).toBe("--url is not a valid URL: not a url");
    const text = "--url must be an https:// origin without a path (for example https://10.0.0.5:8443): ";
    expect(await failureOf({}, { url: "http://192.168.1.111:8443" })).toBe(`${text}http://192.168.1.111:8443`);
    expect(await failureOf({}, { url: "https://192.168.1.111:8443/x" })).toBe(`${text}https://192.168.1.111:8443/x`);
    expect(await failureOf({}, { url: "https://u@192.168.1.111:8443" })).toBe(`${text}https://u@192.168.1.111:8443`);
  });

  test("a host id that is not valid, or is local, is refused", async () => {
    const reason = (id: string) =>
      `the host id ${JSON.stringify(id)} is not valid: use --id with lower-case letters, digits and hyphens (up to 32)`;
    expect(await failureOf({}, { id: "Bad_Id" })).toBe(reason("Bad_Id"));
    expect(await failureOf({}, { id: "local" })).toBe(reason("local"));
  });

  test("a machine that is set up already says what it found", async () => {
    const tail = ". Use --force to replace it. Old files are kept as .bak";
    expect(await failureOf({ existing: [CONFIG] })).toBe(`this machine is already set up (${CONFIG})${tail}`);
    expect(await failureOf({ active: true })).toBe(
      `this machine is already set up (a running claude-rc-launcher service)${tail}`,
    );
    expect(await failureOf({ existing: [CONFIG, UNIT_PATH], active: true })).toBe(
      `this machine is already set up (${CONFIG}, ${UNIT_PATH}, a running claude-rc-launcher service)${tail}`,
    );
  });

  test("a privileged command that fails names the step and the exit code", async () => {
    const { sys } = fake();
    const failing = (stderr: string): Sys => ({
      ...sys,
      sudo: (args, input) => (args[0] === "mkdir" ? { code: 5, stdout: "", stderr } : sys.sudo(args, input)),
    });
    const withText = await fails(run(failing(" no space \n"), fakeHub().hub));
    expect(withText?.message).toBe("creating the configuration directory failed (mkdir exit 5): no space");
    const bare = await fails(run(failing(""), fakeHub().hub));
    expect(bare?.message).toBe("creating the configuration directory failed (mkdir exit 5)");
  });

  test("a running service is restarted after it is enabled", async () => {
    const { sys, world } = fake({ active: true });
    await run(sys, fakeHub().hub, { force: true });
    const calls = world.calls.filter((call) => call.startsWith("sudo systemctl"));
    expect(calls).toEqual([
      "sudo systemctl daemon-reload",
      "sudo systemctl enable --now claude-rc-launcher",
      "sudo systemctl restart claude-rc-launcher",
    ]);
  });

  test("the lines of a good setup", async () => {
    const { sys } = fake();
    const out = await run(sys, fakeHub().hub);
    expect(out[0]).toBe("downloading claude-rc-launcher-linux-x64 (latest release)");
    expect(out).toContain(`installed ${BIN}, ${CONFIG} and ${UNIT_PATH}`);
    expect(out.slice(-4)).toEqual([
      "registered host kirhub at https://192.168.1.111:8443",
      `  fingerprint: ${fingerprint}`,
      `  config:      ${CONFIG}`,
      "To remove it: claude-rc host remove kirhub   and on this machine: sudo systemctl disable --now claude-rc-launcher",
    ]);
  });

  test("a node that is not healthy after 30 seconds says so", async () => {
    const { sys } = fake({ healthy: false });
    const message = (await fails(run(sys, fakeHub().hub)))?.message;
    expect(message).toBe(
      "the node did not become healthy within 30 seconds. Last log lines:\nNov 07 node[1]: startup failed: port in use",
    );
  });
});
