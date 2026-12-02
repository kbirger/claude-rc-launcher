/* eslint-disable id-length -- x and y are the member names of an EC JWK */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jwkFingerprint } from "../../../src/authentik";
import {
  ElevateError,
  ElevateInstaller,
  ELEVATE_CONFIG_PATH,
  ELEVATE_HELPER_PATH,
  ELEVATE_STATE_DIR,
  ELEVATE_SUDOERS_PATH,
  elevateConfigText,
  sudoersText,
} from "../../../src/sudo";
import type { ElevateInstallOptions } from "../../../src/sudo";
import { FakeElevate, makeKey, makeRsaKey, sha256Hex, text } from "./fakeelevate";

const ISSUER = "https://auth.example.com/application/o/claude-rc-sudo/";
const JWKS_URI = "https://auth.example.com/application/o/claude-rc-sudo/jwks/";
const DISCOVERY = "https://auth.example.com/application/o/claude-rc-sudo/.well-known/openid-configuration";
const HELPER_BYTES = new TextEncoder().encode("#!helper");
const SUDOERS_LINE = `alice ALL=(root) NOPASSWD: ${ELEVATE_HELPER_PATH} run *`;

const key = makeKey("kid-a");
const KEY_FILE = "/tmp/key.json";

interface Setup {
  machine: FakeElevate;
  installer: ElevateInstaller;
  out: string[];
  ui: { out: (line: string) => void; ask: (question: string) => Promise<string> };
  asked: string[];
  answer: { value: string };
}

function setup(version = "dev"): Setup {
  const machine = new FakeElevate();
  machine.local.set("/tmp/helper", HELPER_BYTES);
  machine.local.set(KEY_FILE, new TextEncoder().encode(JSON.stringify({ keys: [key] })));
  const out: string[] = [];
  const asked: string[] = [];
  const answer = { value: "n" };

  const ui = {
    out: (line: string) => out.push(line),
    ask: (question: string) => {
      asked.push(question);
      return Promise.resolve(answer.value);
    },
  };

  return { machine, installer: new ElevateInstaller(machine, { version }), out, ui, asked, answer };
}

function options(extra: Partial<ElevateInstallOptions> = {}): ElevateInstallOptions {
  return {
    issuer: ISSUER,
    clientId: "sudo-client",
    users: ["alice"],
    approvers: ["boss"],
    helperFile: "/tmp/helper",
    keyFile: KEY_FILE,
    keyFingerprint: jwkFingerprint(key),
    ...extra,
  };
}

async function failure(promise: Promise<unknown>): Promise<ElevateError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ElevateError);
    return error as ElevateError;
  }

  throw new Error("expected the install to fail");
}

describe("ElevateInstaller.install", () => {
  test("writes the four paths with modes 755, 644, 700 and 440", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options(), ui);
    expect(machine.paths()).toEqual(
      [ELEVATE_CONFIG_PATH, ELEVATE_HELPER_PATH, ELEVATE_STATE_DIR, ELEVATE_SUDOERS_PATH].sort(),
    );
    expect(machine.files.get(ELEVATE_HELPER_PATH)?.mode).toBe(0o755);
    expect(machine.files.get(ELEVATE_CONFIG_PATH)?.mode).toBe(0o644);
    expect(machine.dirs.get(ELEVATE_STATE_DIR)).toBe(0o700);
    expect(machine.files.get(ELEVATE_SUDOERS_PATH)?.mode).toBe(0o440);
    expect(machine.temps.size).toBe(0);
    expect(machine.files.get(ELEVATE_HELPER_PATH)?.data).toEqual(HELPER_BYTES);
  });

  test("the paths are the ones of the spec", () => {
    expect(ELEVATE_HELPER_PATH).toBe("/usr/local/libexec/claude-rc-elevate");
    expect(ELEVATE_CONFIG_PATH).toBe("/etc/claude-rc/elevate.json");
    expect(ELEVATE_STATE_DIR).toBe("/var/lib/claude-rc-elevate");
    expect(ELEVATE_SUDOERS_PATH).toBe("/etc/sudoers.d/claude-rc-elevate");
  });

  test("elevate.json has exactly the keys of the Go Config, and the node name defaults to the hostname", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options(), ui);
    expect(JSON.parse(text(machine.files.get(ELEVATE_CONFIG_PATH)?.data))).toEqual({
      node: "node-1",
      issuer: ISSUER,
      clientId: "sudo-client",
      keys: [{ kid: "kid-a", kty: "EC", crv: "P-256", x: key.x, y: key.y }],
      approvers: ["boss"],
      runAs: ["root"],
      path: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    });
  });

  test("the node name and the run-as users of the options go into the file", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options({ nodeName: "aihub", runAs: ["root", "deploy"] }), ui);
    const config = JSON.parse(text(machine.files.get(ELEVATE_CONFIG_PATH)?.data)) as { node: string; runAs: string[] };
    expect(config.node).toBe("aihub");
    expect(config.runAs).toEqual(["root", "deploy"]);
  });

  test("the sudoers file has one line for each user, and visudo checked that text before the rename", async () => {
    const { machine, installer, ui } = setup();
    machine.addAccounts("bob_2", "svc-user$");
    await installer.install(options({ users: ["alice", "bob_2", "svc-user$"] }), ui);
    const sudoers = text(machine.files.get(ELEVATE_SUDOERS_PATH)?.data);
    const lines = sudoers.split("\n").filter((line) => line !== "" && !line.startsWith("#"));
    expect(lines).toEqual([
      SUDOERS_LINE,
      `bob_2 ALL=(root) NOPASSWD: ${ELEVATE_HELPER_PATH} run *`,
      `svc-user$ ALL=(root) NOPASSWD: ${ELEVATE_HELPER_PATH} run *`,
    ]);
    expect(machine.visudoSaw).toEqual([sudoers]);
  });

  test("install writes exactly the texts of elevateConfigText and sudoersText", async () => {
    const { machine, installer, ui } = setup();
    machine.addAccounts("bob_2");
    await installer.install(options({ users: ["alice", "bob_2"] }), ui);
    const config = elevateConfigText({
      node: "node-1",
      issuer: ISSUER,
      clientId: "sudo-client",
      key: { kid: "kid-a", kty: "EC", crv: "P-256", x: key.x, y: key.y },
      approvers: ["boss"],
      runAs: ["root"],
    });
    expect(text(machine.files.get(ELEVATE_CONFIG_PATH)?.data)).toBe(config);
    const sudoers = sudoersText(["alice", "bob_2"]);
    expect(text(machine.files.get(ELEVATE_SUDOERS_PATH)?.data)).toBe(sudoers);
    expect(sudoers.startsWith("# Managed by claude-rc-launcher.")).toBe(true);
  });

  test("the temporary name of the sudoers file holds a dot, so sudo ignores it", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options(), ui);
    const temp = machine.log.find((entry) => entry.startsWith(`temp ${ELEVATE_SUDOERS_PATH}`));
    expect(temp).toBeDefined();
    expect(temp?.slice(`temp ${ELEVATE_SUDOERS_PATH}`.length)).toStartWith(".");
  });

  test("the sudoers file is the last rename, so no grant exists before the helper and the config", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options(), ui);
    const renames = machine.log.filter((entry) => entry.startsWith("rename "));
    expect(renames).toEqual([
      `rename ${ELEVATE_HELPER_PATH}`,
      `rename ${ELEVATE_CONFIG_PATH}`,
      `rename ${ELEVATE_SUDOERS_PATH}`,
    ]);
  });

  test("prints the fingerprint in the form of the setup", async () => {
    const { installer, ui, out } = setup();
    await installer.install(options(), ui);
    expect(out).toContain(`sudo key fingerprint: ${jwkFingerprint(key)}`);
  });

  test("a fingerprint mismatch writes nothing", async () => {
    const { machine, installer, ui } = setup();
    const error = await failure(installer.install(options({ keyFingerprint: "0".repeat(64) }), ui));
    expect(error.message).toContain(jwkFingerprint(key));
    expect(machine.log).toEqual([]);
    expect(machine.paths()).toEqual([]);
  });

  test("a fingerprint in capital letters matches", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options({ keyFingerprint: ` ${jwkFingerprint(key).toUpperCase()} ` }), ui);
    expect(machine.files.has(ELEVATE_SUDOERS_PATH)).toBe(true);
  });

  test("no fingerprint and no --interactive refuses and writes nothing", async () => {
    const { machine, installer, ui } = setup();
    const error = await failure(installer.install(options({ keyFingerprint: undefined }), ui));
    expect(error.message).toBe("confirm the key: pass --key-fingerprint or --interactive");
    expect(machine.log).toEqual([]);
  });

  test("--interactive asks, and a yes installs", async () => {
    const { machine, installer, ui, asked, answer } = setup();
    answer.value = "y";
    await installer.install(options({ keyFingerprint: undefined, interactive: true }), ui);
    expect(asked).toEqual(["Is this the fingerprint that the authentik setup printed? [y/N] "]);
    expect(machine.files.has(ELEVATE_SUDOERS_PATH)).toBe(true);
  });

  test("--interactive with any answer but y refuses and writes nothing", async () => {
    const { machine, installer, ui, answer } = setup();

    for (const value of ["", "n", "yes please", "N"]) {
      answer.value = value;
      const error = await failure(installer.install(options({ keyFingerprint: undefined, interactive: true }), ui));
      expect(error.message).toContain("not confirmed");
    }

    expect(machine.log).toEqual([]);
  });

  test("a failing visudo leaves no sudoers file, no temporary file and no other file", async () => {
    const { machine, installer, ui } = setup();
    machine.visudoAnswer = { code: 1, stdout: "", stderr: "syntax error near line 2" };
    const error = await failure(installer.install(options(), ui));
    expect(error.message).toContain("visudo");
    expect(error.message).toContain("syntax error near line 2");
    expect(machine.paths()).toEqual([]);
    expect(machine.temps.size).toBe(0);
  });

  test("a failed rename removes the temporary files", async () => {
    const { machine, installer, ui } = setup();
    machine.failRenameOf = ELEVATE_CONFIG_PATH;
    await failure(installer.install(options(), ui));
    expect(machine.temps.size).toBe(0);
    expect(machine.files.has(ELEVATE_SUDOERS_PATH)).toBe(false);
  });

  test("a machine that is not root refuses before anything else", async () => {
    const { machine, installer, ui } = setup();
    machine.root = false;
    const error = await failure(installer.install(options(), ui));
    expect(error.message).toContain("needs root");
    expect(machine.log).toEqual([]);
    expect(machine.fetched).toEqual([]);
  });

  test.each([
    ["a space", "al ice"],
    ["a comma", "alice,bob"],
    ["a tab", "al\tice"],
    ["a newline", "alice\nroot ALL=(ALL) NOPASSWD: ALL"],
    ["a capital letter", "Alice"],
    ["a leading digit", "1alice"],
    ["a quote", 'ali"ce'],
    ["a backslash", "ali\\ce"],
    ["a percent sign (a group in sudoers)", "%wheel"],
    ["a plus sign (a netgroup in sudoers)", "+net"],
    ["an exclamation mark", "!alice"],
    ["the dollar sign in the middle", "ali$ce"],
    ["more than 32 characters", `a${"b".repeat(32)}`],
    ["an empty name", ""],
    ["ALL", "ALL"],
  ])("a session user with %s is refused", async (_label, name) => {
    const { machine, installer, ui } = setup();
    const error = await failure(installer.install(options({ users: ["bob", name] }), ui));
    expect(error.message).toContain("session user");
    expect(machine.log).toEqual([]);
  });

  test("a name of 32 characters is accepted", async () => {
    const { machine, installer, ui } = setup();
    machine.addAccounts(`a${"b".repeat(31)}`);
    await installer.install(options({ users: [`a${"b".repeat(31)}`] }), ui);
    expect(machine.files.has(ELEVATE_SUDOERS_PATH)).toBe(true);
  });

  test("a run-as user is checked like a session user", async () => {
    const { installer, ui } = setup();
    const error = await failure(installer.install(options({ runAs: ["root", "de ploy"] }), ui));
    expect(error.message).toContain("run-as user");
  });

  test.each([
    ["a comma", "bo,ss"],
    ["a space", "bo ss"],
    ["a quote", 'bo"ss'],
    ["a control character", "bo\u0007ss"],
    ["a newline", "boss\n"],
    ["an empty name", ""],
  ])("an approver with %s is refused", async (_label, name) => {
    const { machine, installer, ui } = setup();
    const error = await failure(installer.install(options({ approvers: ["good", name] }), ui));
    expect(error.message).toContain("approver");
    expect(machine.log).toEqual([]);
  });

  test("an approver can be an e-mail address", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options({ approvers: ["Boss.Name+sudo@example.com"] }), ui);
    const config = JSON.parse(text(machine.files.get(ELEVATE_CONFIG_PATH)?.data)) as { approvers: string[] };
    expect(config.approvers).toEqual(["Boss.Name+sudo@example.com"]);
  });

  test("no user, or no approver, is refused", async () => {
    const { installer, ui } = setup();
    expect((await failure(installer.install(options({ users: [] }), ui))).message).toContain("session user");
    expect((await failure(installer.install(options({ approvers: [] }), ui))).message).toContain("approver");
  });

  test.each([
    "http://auth.example.com/o/x/",
    "ftp://auth.example.com/",
    "auth.example.com",
    'https://a.example.com/"x',
  ])("the issuer %s is refused", async (issuer) => {
    const { machine, installer, ui } = setup();
    const error = await failure(installer.install(options({ issuer }), ui));
    expect(error.message).toContain("issuer");
    expect(machine.log).toEqual([]);
  });

  test("a client id or a node name with a quote, a space or a comma is refused", async () => {
    const { installer, ui } = setup();
    expect((await failure(installer.install(options({ clientId: 'a"b' }), ui))).message).toContain("client id");
    expect((await failure(installer.install(options({ nodeName: "my node" }), ui))).message).toContain("node name");
    expect((await failure(installer.install(options({ nodeName: "a,b" }), ui))).message).toContain("node name");
  });
});

describe("ElevateInstaller.install, the helper", () => {
  test("a dev build without --helper stops with a clear message", async () => {
    const { machine, installer, ui } = setup("dev");
    const error = await failure(installer.install(options({ helperFile: undefined }), ui));
    expect(error.message).toContain("--helper");
    expect(error.message).toContain("dev build");
    expect(machine.log).toEqual([]);
    expect(machine.fetched).toEqual([]);
  });

  test("a missing --helper file stops the install", async () => {
    const { machine, installer, ui } = setup();
    const error = await failure(installer.install(options({ helperFile: "/tmp/none" }), ui));
    expect(error.message).toContain("/tmp/none");
    expect(machine.log).toEqual([]);
  });

  test("a release build downloads the helper of its own tag and checks SHA256SUMS", async () => {
    const { machine, installer, ui } = setup("1.2.3");
    const base = "https://github.com/kbirger/claude-rc-launcher/releases/download/v1.2.3";
    machine.web.set(`${base}/claude-rc-elevate-linux-x64`, HELPER_BYTES);
    machine.web.set(`${base}/SHA256SUMS`, `${sha256Hex(HELPER_BYTES)}  claude-rc-elevate-linux-x64\n`);
    await installer.install(options({ helperFile: undefined }), ui);
    expect(machine.files.get(ELEVATE_HELPER_PATH)?.data).toEqual(HELPER_BYTES);
  });

  test("the asset names are the ones that scripts/ci/compile-binaries.sh publishes", async () => {
    for (const [cpu, asset] of [
      ["x64", "claude-rc-elevate-linux-x64"],
      ["arm64", "claude-rc-elevate-linux-arm64"],
    ] as const) {
      const { machine, installer, ui } = setup("1.2.3");
      machine.cpu = cpu;
      const base = "https://github.com/kbirger/claude-rc-launcher/releases/download/v1.2.3";
      machine.web.set(`${base}/${asset}`, HELPER_BYTES);
      machine.web.set(`${base}/SHA256SUMS`, `${sha256Hex(HELPER_BYTES)}  ${asset}\n`);
      await installer.install(options({ helperFile: undefined }), ui);
      expect(machine.fetched).toContain(`${base}/${asset}`);
    }
  });

  test("a test build downloads from its own release", async () => {
    const { machine, installer, ui } = setup("0.36.0-test.featx.abc1234");
    const base = "https://github.com/kbirger/claude-rc-launcher/releases/download/v0.36.0-test.featx.abc1234";
    machine.web.set(`${base}/claude-rc-elevate-linux-x64`, HELPER_BYTES);
    machine.web.set(`${base}/SHA256SUMS`, `${sha256Hex(HELPER_BYTES)}  claude-rc-elevate-linux-x64\n`);
    await installer.install(options({ helperFile: undefined }), ui);
    expect(machine.files.get(ELEVATE_HELPER_PATH)?.data).toEqual(HELPER_BYTES);
  });

  test("a failed download suggests --helper", async () => {
    const { installer, ui } = setup("1.2.3");
    const error = await failure(installer.install(options({ helperFile: undefined }), ui));
    expect(error.message).toContain("Or pass --helper <file>");
  });

  test("the helper hash is printed", async () => {
    const { installer, ui, out } = setup();
    await installer.install(options(), ui);
    expect(out).toContain(`helper sha256: ${sha256Hex(HELPER_BYTES)}`);
  });

  test("a --helper file that is a link is refused", async () => {
    const { machine, installer, ui } = setup();
    machine.links.add("/tmp/helper");
    const error = await failure(installer.install(options(), ui));
    expect(error.message).toContain("link");
    expect(error.message).toContain("sudo install -o root -m 755 /tmp/helper");
    expect(machine.log).toEqual([]);
  });

  test("a --helper file owned by another user is refused", async () => {
    const { machine, installer, ui } = setup();
    machine.localStat.set("/tmp/helper", { uid: 1000 });
    const error = await failure(installer.install(options(), ui));
    expect(error.message).toContain("owned by root");
    expect(error.message).toContain("sudo install -o root -m 755");
    expect(machine.log).toEqual([]);
  });

  test.each([0o664, 0o646, 0o666, 0o775])("a --helper file with mode %o is refused", async (mode) => {
    const { machine, installer, ui } = setup();
    machine.localStat.set("/tmp/helper", { mode });
    const error = await failure(installer.install(options(), ui));
    expect(error.message).toContain("not writable by group or others");
    expect(machine.log).toEqual([]);
  });

  test("a --helper file that is not a regular file is refused", async () => {
    const { machine, installer, ui } = setup();
    machine.localStat.set("/tmp/helper", { kind: "other" });
    expect((await failure(installer.install(options(), ui))).message).toContain("not a regular file");
  });

  test("a root-owned --helper file with mode 755 is accepted", async () => {
    const { machine, installer, ui } = setup();
    machine.localStat.set("/tmp/helper", { mode: 0o755 });
    await installer.install(options(), ui);
    expect(machine.files.has(ELEVATE_SUDOERS_PATH)).toBe(true);
  });

  test("an arm64 machine asks for the arm64 asset", async () => {
    const { machine, installer, ui } = setup("1.2.3");
    machine.cpu = "arm64";
    const base = "https://github.com/kbirger/claude-rc-launcher/releases/download/v1.2.3";
    machine.web.set(`${base}/claude-rc-elevate-linux-arm64`, HELPER_BYTES);
    machine.web.set(`${base}/SHA256SUMS`, `${sha256Hex(HELPER_BYTES)}  claude-rc-elevate-linux-arm64\n`);
    await installer.install(options({ helperFile: undefined }), ui);
    expect(machine.fetched).toContain(`${base}/claude-rc-elevate-linux-arm64`);
  });

  test("a checksum that does not match writes nothing", async () => {
    const { machine, installer, ui } = setup("1.2.3");
    const base = "https://github.com/kbirger/claude-rc-launcher/releases/download/v1.2.3";
    machine.web.set(`${base}/claude-rc-elevate-linux-x64`, HELPER_BYTES);
    machine.web.set(`${base}/SHA256SUMS`, `${"0".repeat(64)}  claude-rc-elevate-linux-x64\n`);
    const error = await failure(installer.install(options({ helperFile: undefined }), ui));
    expect(error.message).toContain("checksum");
    expect(machine.log).toEqual([]);
  });

  test("an unsupported CPU stops the install", async () => {
    const { machine, installer, ui } = setup("1.2.3");
    machine.cpu = "ia32";
    const error = await failure(installer.install(options({ helperFile: undefined }), ui));
    expect(error.message).toContain("ia32");
  });

  test("a test build with a version that is no release tag needs --helper", async () => {
    const { installer, ui } = setup("0.36.0+feat-x.abc123");
    const error = await failure(installer.install(options({ helperFile: undefined }), ui));
    expect(error.message).toContain("--helper");
  });
});

describe("ElevateInstaller.install, the key", () => {
  function web(
    machine: FakeElevate,
    keys: unknown[],
    discovery: unknown = { issuer: ISSUER, jwks_uri: JWKS_URI },
  ): void {
    machine.web.set(DISCOVERY, JSON.stringify(discovery));
    machine.web.set(JWKS_URI, JSON.stringify({ keys }));
  }

  test("the key comes from the discovery document and its jwks_uri, over https, without a redirect", async () => {
    const { machine, installer, ui } = setup();
    web(machine, [{ ...key, use: "sig", alg: "ES256" }]);
    await installer.install(options({ keyFile: undefined }), ui);
    expect(machine.fetched).toEqual([DISCOVERY, JWKS_URI]);
    expect(machine.redirects).toEqual(["error", "error"]);
    const config = JSON.parse(text(machine.files.get(ELEVATE_CONFIG_PATH)?.data)) as { keys: unknown[] };
    expect(config.keys).toEqual([{ kid: "kid-a", kty: "EC", crv: "P-256", x: key.x, y: key.y }]);
  });

  test("an issuer that differs from the issuer of the discovery document is refused, with both values", async () => {
    const { machine, installer, ui } = setup();
    web(machine, [key]);
    const issuer = ISSUER.replace(/\/$/, "");
    const error = await failure(installer.install(options({ keyFile: undefined, issuer }), ui));
    expect(error.message).toContain(JSON.stringify(ISSUER));
    expect(error.message).toContain(JSON.stringify(issuer));
    expect(machine.fetched).toEqual([DISCOVERY]);
    expect(machine.log).toEqual([]);
  });

  test("an issuer without a trailing slash finds the discovery document when the document says the same", async () => {
    const { machine, installer, ui } = setup();
    const issuer = ISSUER.replace(/\/$/, "");
    web(machine, [key], { issuer, jwks_uri: JWKS_URI });
    await installer.install(options({ keyFile: undefined, issuer }), ui);
    expect(machine.fetched[0]).toBe(DISCOVERY);
    const config = JSON.parse(text(machine.files.get(ELEVATE_CONFIG_PATH)?.data)) as { issuer: string };
    expect(config.issuer).toBe(issuer);
  });

  test("a discovery document without an issuer is refused", async () => {
    const { machine, installer, ui } = setup();
    web(machine, [key], { jwks_uri: JWKS_URI });
    expect((await failure(installer.install(options({ keyFile: undefined }), ui))).message).toContain("issuer");
  });

  test.each([
    ["a space", "kid a"],
    ["a comma", "kid,a"],
    ["a quote", 'kid"a'],
    ["a newline", "kid\na"],
    ["an empty value", ""],
    ["129 characters", "k".repeat(129)],
  ])("a key id with %s is refused", async (_label, kid) => {
    const { machine, installer, ui } = setup();
    web(machine, [{ ...key, kid }]);
    expect((await failure(installer.install(options({ keyFile: undefined }), ui))).message).toContain("key id");
  });

  test("a key id of 128 characters is accepted", async () => {
    const { machine, installer, ui } = setup();
    web(machine, [{ ...key, kid: "k".repeat(128) }]);
    await installer.install(options({ keyFile: undefined }), ui);
    expect(machine.files.has(ELEVATE_SUDOERS_PATH)).toBe(true);
  });

  test.each([
    ["x is too short", { x: Buffer.alloc(31, 1).toString("base64url") }],
    ["y is too long", { y: Buffer.alloc(33, 1).toString("base64url") }],
    ["x has padding", { x: `${Buffer.alloc(32, 1).toString("base64url")}=` }],
    ["y is standard base64", { y: "+/".repeat(21) + "+A" }],
    ["x is empty", { x: "" }],
    ["y is not text", { y: 5 }],
  ])("a key where %s is refused", async (_label, change) => {
    const { machine, installer, ui } = setup();
    web(machine, [{ ...key, ...change }]);
    expect((await failure(installer.install(options({ keyFile: undefined }), ui))).message).toContain("32 bytes");
    expect(machine.log).toEqual([]);
  });

  test("keys that are not EC P-256 signing keys are ignored", async () => {
    const { machine, installer, ui } = setup();
    web(machine, [makeRsaKey(), { ...makeKey("enc"), use: "enc" }, { ...makeKey("p384"), crv: "P-384" }, key]);
    await installer.install(options({ keyFile: undefined }), ui);
    const config = JSON.parse(text(machine.files.get(ELEVATE_CONFIG_PATH)?.data)) as { keys: { kid: string }[] };
    expect(config.keys.map((item) => item.kid)).toEqual(["kid-a"]);
  });

  test("two usable keys are refused", async () => {
    const { machine, installer, ui } = setup();
    web(machine, [key, makeKey("kid-b")]);
    const error = await failure(installer.install(options({ keyFile: undefined }), ui));
    expect(error.message).toContain("exactly one");
    expect(machine.log).toEqual([]);
  });

  test("no usable key is refused", async () => {
    const { machine, installer, ui } = setup();
    web(machine, [makeRsaKey()]);
    expect((await failure(installer.install(options({ keyFile: undefined }), ui))).message).toContain("exactly one");
  });

  test("a key without a key id is refused", async () => {
    const { machine, installer, ui } = setup();
    web(machine, [{ kty: key.kty, crv: key.crv, x: key.x, y: key.y }]);
    expect((await failure(installer.install(options({ keyFile: undefined }), ui))).message).toContain("key id");
  });

  test("a jwks_uri on another host is refused and never fetched", async () => {
    const { machine, installer, ui } = setup();
    web(machine, [key], { issuer: ISSUER, jwks_uri: "https://evil.example.net/jwks/" });
    machine.web.set("https://evil.example.net/jwks/", JSON.stringify({ keys: [key] }));
    const error = await failure(installer.install(options({ keyFile: undefined }), ui));
    expect(error.message).toContain("jwks_uri");
    expect(machine.fetched).toEqual([DISCOVERY]);
  });

  test("a jwks_uri over http is refused", async () => {
    const { machine, installer, ui } = setup();
    web(machine, [key], { issuer: ISSUER, jwks_uri: "http://auth.example.com/jwks/" });
    expect((await failure(installer.install(options({ keyFile: undefined }), ui))).message).toContain("jwks_uri");
  });

  test("a failed fetch stops the install with the url", async () => {
    const { machine, installer, ui } = setup();
    const error = await failure(installer.install(options({ keyFile: undefined }), ui));
    expect(error.message).toContain(DISCOVERY);
    expect(machine.log).toEqual([]);
  });

  test("the key file can hold a JWK set or one JWK", async () => {
    const { machine, installer, ui } = setup();
    machine.local.set(KEY_FILE, new TextEncoder().encode(JSON.stringify(key)));
    await installer.install(options(), ui);
    expect(machine.files.has(ELEVATE_SUDOERS_PATH)).toBe(true);
  });

  test("a missing key file stops the install", async () => {
    const { machine, installer, ui } = setup();
    const error = await failure(installer.install(options({ keyFile: "/tmp/none.json" }), ui));
    expect(error.message).toContain("/tmp/none.json");
    expect(machine.log).toEqual([]);
  });
});

describe("ElevateInstaller.install, the machine checks and /etc/sudoers", () => {
  const withoutInclude = (machine: FakeElevate) =>
    machine.local.set("/etc/sudoers", new TextEncoder().encode("Defaults env_reset\n"));

  test("a machine that fails a check stops before the helper or the key is read", async () => {
    const { machine, installer, ui } = setup();
    machine.sockets.clear();
    const error = await failure(installer.install(options({ keyFile: undefined }), ui));
    expect(error.message).toContain("/dev/log is not a socket");
    expect(machine.fetched).toEqual([]);
    expect(machine.log).toEqual([]);
  });

  test("without the include line and without --fix-sudoers, nothing is read or written", async () => {
    const { machine, installer, ui } = setup();
    withoutInclude(machine);
    const error = await failure(installer.install(options({ keyFile: undefined }), ui));
    expect(error.message).toContain("--fix-sudoers");
    expect(machine.fetched).toEqual([]);
    expect(machine.log).toEqual([]);
  });

  test("--fix-sudoers adds the include line, then installs the files", async () => {
    const { machine, installer, ui, out } = setup();
    withoutInclude(machine);
    await installer.install(options({ fixSudoers: true }), ui);
    expect(text(machine.files.get("/etc/sudoers")?.data)).toContain("@includedir /etc/sudoers.d\n");
    expect(machine.files.has(ELEVATE_SUDOERS_PATH)).toBe(true);
    expect(out.some((line) => line.startsWith('added "@includedir /etc/sudoers.d" to /etc/sudoers'))).toBe(true);
    const renames = machine.log.filter((line) => line.startsWith("rename"));
    expect(renames.at(-1)).toBe(`rename ${ELEVATE_SUDOERS_PATH}`);
    expect(renames.indexOf("rename /etc/sudoers")).toBeLessThan(renames.indexOf(`rename ${ELEVATE_HELPER_PATH}`));
  });

  test("a key that does not match leaves /etc/sudoers unchanged, also with --fix-sudoers", async () => {
    const { machine, installer, ui } = setup();
    withoutInclude(machine);
    await failure(installer.install(options({ fixSudoers: true, keyFingerprint: "00".repeat(32) }), ui));
    expect(machine.files.has("/etc/sudoers")).toBe(false);
    expect(machine.log).toEqual([]);
  });
});

describe("ElevateInstaller.remove", () => {
  test("removes the sudoers file, the config and the helper in this order, and keeps the state folder", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options(), ui);
    machine.log.length = 0;
    const result = await installer.remove();
    expect(machine.paths()).toEqual([ELEVATE_STATE_DIR]);
    expect(machine.log).toEqual([
      `remove ${ELEVATE_SUDOERS_PATH}`,
      `remove ${ELEVATE_CONFIG_PATH}`,
      `remove ${ELEVATE_HELPER_PATH}`,
    ]);
    expect(result).toEqual({
      removed: [ELEVATE_SUDOERS_PATH, ELEVATE_CONFIG_PATH, ELEVATE_HELPER_PATH],
      kept: [ELEVATE_STATE_DIR],
    });
  });

  test("a machine without the files has nothing to remove and no error", async () => {
    const { installer } = setup();
    expect(await installer.remove()).toEqual({ removed: [], kept: [] });
  });

  test("a machine that is not root refuses", async () => {
    const { machine, installer } = setup();
    machine.root = false;
    expect((await failure(installer.remove())).message).toContain("needs root");
  });
});

describe("ElevateInstaller.status", () => {
  test("reports a missing file", async () => {
    const { installer } = setup();
    const status = await installer.status();
    expect(status.files.map((file) => file.path)).toEqual([
      ELEVATE_HELPER_PATH,
      ELEVATE_CONFIG_PATH,
      ELEVATE_STATE_DIR,
      ELEVATE_SUDOERS_PATH,
    ]);
    expect(status.files.every((file) => file.state === "missing")).toBe(true);
    expect(status.ok).toBe(false);
  });

  test("reports whether /etc/sudoers reads /etc/sudoers.d", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options(), ui);
    expect((await installer.status()).sudoersDir).toBe("yes");
    machine.local.set("/etc/sudoers", new TextEncoder().encode("Defaults env_reset\n"));
    const status = await installer.status();
    expect(status.sudoersDir).toBe("no");
    expect(status.ok).toBe(false);
    machine.root = false;
    expect((await installer.status()).sudoersDir).toBe("skipped");
  });

  test("reports the modes, the owner, the node name and the key id after an install", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options({ nodeName: "aihub" }), ui);
    const status = await installer.status();
    expect(status.files.map((file) => file.state)).toEqual([
      { mode: 0o755, owner: "root" },
      { mode: 0o644, owner: "root" },
      { mode: 0o700, owner: "root" },
      { mode: 0o440, owner: "root" },
    ]);
    expect(status.node).toBe("aihub");
    expect(status.keyIds).toEqual(["kid-a"]);
    expect(status.visudo).toBe("ok");
    expect(status.ok).toBe(true);
    expect(machine.visudoWholeRuns).toBe(1);
  });

  test("a failing visudo -c makes the status not ok", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options(), ui);
    machine.visudoAnswer = { code: 1, stdout: "", stderr: "bad" };
    const status = await installer.status();
    expect(status.visudo).toBe("failed");
    expect(status.ok).toBe(false);
  });

  test("a wrong mode makes the status not ok", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options(), ui);
    const sudoers = machine.files.get(ELEVATE_SUDOERS_PATH);
    if (sudoers) sudoers.mode = 0o666;
    const status = await installer.status();
    expect(status.ok).toBe(false);
  });

  test("a path of the wrong type is reported as a link or as not a file", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options(), ui);
    machine.statOf.set(ELEVATE_SUDOERS_PATH, { kind: "link", mode: 0o440, uid: 0 });
    machine.statOf.set(ELEVATE_CONFIG_PATH, { kind: "dir", mode: 0o644, uid: 0 });
    machine.statOf.set(ELEVATE_STATE_DIR, { kind: "file", mode: 0o700, uid: 0 });
    const status = await installer.status();
    const wrong = status.files.map((file) => (file.state === "missing" ? undefined : file.state.wrongType));
    expect(wrong).toEqual([undefined, "not a file", "not a folder", "a link"]);
    expect(status.ok).toBe(false);
  });

  test("a machine that is not root skips visudo", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options(), ui);
    machine.root = false;
    const status = await installer.status();
    expect(status.visudo).toBe("skipped");
    expect(machine.visudoWholeRuns).toBe(0);
  });

  test("a config that cannot be read is reported", async () => {
    const { machine, installer, ui } = setup();
    await installer.install(options(), ui);
    const config = machine.files.get(ELEVATE_CONFIG_PATH);
    if (config) config.data = new TextEncoder().encode("{not json");
    const status = await installer.status();
    expect(status.node).toBeUndefined();
    expect(status.configError).toBeDefined();
    expect(status.ok).toBe(false);
  });
});

// The file that the installer writes must be one that the helper accepts. This runs the Go LoadConfig of elevate/ on a
// real file in a temporary folder. It needs Go: the test is skipped when Go is neither on PATH nor at
// /root/.local/go/bin/go.
const GO = Bun.which("go") ?? (existsSync("/root/.local/go/bin/go") ? "/root/.local/go/bin/go" : undefined);
const NODE_NAME = "go-test-node";

describe("the Go helper reads the file of the installer", () => {
  test.skipIf(GO === undefined)(
    "LoadConfig accepts elevate.json (skipped without Go on PATH)",
    async () => {
      const { machine, installer, ui } = setup();
      await installer.install(options({ nodeName: NODE_NAME, runAs: ["root", "deploy"] }), ui);
      const data = machine.files.get(ELEVATE_CONFIG_PATH)?.data ?? new Uint8Array();
      const folder = mkdtempSync(join(tmpdir(), "elevate-config-"));

      try {
        const file = join(folder, "elevate.json");
        writeFileSync(file, data);
        chmodSync(file, 0o644);

        const run = Bun.spawnSync(
          [GO ?? "go", "test", "-count=1", "-run", "TestLoadConfigOfTheInstaller", "-v", "./..."],
          {
            cwd: join(import.meta.dir, "../../../../elevate"),
            env: { ...process.env, ELEVATE_CONFIG_FILE: file, ELEVATE_EXPECT_NODE: NODE_NAME },
          },
        );

        const output = `${run.stdout.toString()}${run.stderr.toString()}`;
        expect(output).toContain("--- PASS: TestLoadConfigOfTheInstaller");
        expect(run.exitCode).toBe(0);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
      // `go test` compiles the module first, which takes far longer than the default 5 seconds on a cold runner.
    },
    120_000,
  );
});
