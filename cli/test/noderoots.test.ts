import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ExitError } from "../src/creds";
import { main } from "../src/index";
import type { Env } from "../src/index";
import { addRoot, effectiveRoots, normalizeRoot, removeRoot, renderChecked } from "../src/noderoots";
import type { Sys } from "../src/nodesetup";

describe("pure functions", () => {
  test("effectiveRoots falls back to the home of the service user", () => {
    expect(effectiveRoots({})).toEqual({ roots: ["/root"], implicit: true });
    expect(effectiveRoots({ instance: { service_user: "dev" } })).toEqual({ roots: ["/home/dev"], implicit: true });
  });

  test("effectiveRoots returns the configured roots", () => {
    expect(effectiveRoots({ instance: { service_home: "/srv/h", roots: ["/a"] } })).toEqual({
      roots: ["/a"],
      implicit: false,
    });
  });

  test("effectiveRoots uses service_home when there are no roots", () => {
    expect(effectiveRoots({ instance: { service_home: "/srv/h" } })).toEqual({ roots: ["/srv/h"], implicit: true });
  });

  test("normalizeRoot removes a trailing slash and keeps the root", () => {
    expect(normalizeRoot("/srv/p/")).toBe("/srv/p");
    expect(normalizeRoot("/")).toBe("/");
  });

  test("normalizeRoot rejects an empty, relative or .. path", () => {
    for (const bad of ["", "srv", "/a/../b"]) expect(() => normalizeRoot(bad)).toThrow(ExitError);
  });

  test("addRoot keeps the default root as the first root", () => {
    const result = addRoot({ instance: { service_user: "dev" } }, "/srv/p");
    expect(result.roots).toEqual(["/home/dev", "/srv/p"]);
    expect(result.seeded).toBe("/home/dev");
    expect(result.changed).toBe(true);
    expect(result.cfg).toEqual({ instance: { service_user: "dev", roots: ["/home/dev", "/srv/p"] } });
  });

  test("addRoot of an existing root changes nothing", () => {
    const cfg = { instance: { roots: ["/a", "/b"] } };
    const result = addRoot(cfg, "/b/");
    expect(result.changed).toBe(false);
    expect(result.cfg).toEqual(cfg);
    expect(result.seeded).toBeUndefined();
  });

  test("addRoot does not change its input", () => {
    const cfg = { instance: { roots: ["/a"] } };
    addRoot(cfg, "/b");
    expect(cfg).toEqual({ instance: { roots: ["/a"] } });
  });

  test("removeRoot refuses a folder that is not a root", () => {
    expect(() => removeRoot({ instance: { roots: ["/a", "/b"] } }, "/c")).toThrow(ExitError);
  });

  test("removeRoot refuses the last root", () => {
    expect(() => removeRoot({ instance: { roots: ["/a"] } }, "/a")).toThrow(ExitError);
  });

  test("removeRoot keeps the other root", () => {
    const result = removeRoot({ instance: { roots: ["/a", "/b"] } }, "/a");
    expect(result.roots).toEqual(["/b"]);
    expect(result.cfg).toEqual({ instance: { roots: ["/b"] } });
  });

  test("removeRoot can remove the default root once another root exists", () => {
    const added = addRoot({}, "/srv/p");
    expect(removeRoot(added.cfg, "/root").roots).toEqual(["/srv/p"]);
  });

  test("a root in the file that holds .. does not block add or remove", () => {
    const cfg = { instance: { roots: ["/srv/../opt", "/b"] } };
    expect(addRoot(cfg, "/x").roots).toEqual(["/srv/../opt", "/b", "/x"]);
    expect(removeRoot(cfg, "/b").roots).toEqual(["/srv/../opt"]);
    expect(removeRoot(cfg, "/opt").roots).toEqual(["/b"]);
    expect(addRoot(cfg, "/opt").changed).toBe(false);
  });

  test("renderChecked keeps the other tables of the file", () => {
    const before = {
      mode: "node",
      tls: { names: ["a.internal"] },
      node_auth: { hub_key: [{ public_key: "k1" }, { public_key: "k2" }] },
    };
    const after = { ...before, instance: { roots: ["/a"] } };
    const text = renderChecked(before, after);
    expect(Bun.TOML.parse(text)).toEqual(after);
  });

  test("renderChecked refuses a change outside instance.roots", () => {
    const before = { tls: { names: ["a.internal"] }, instance: { roots: ["/a"] } };
    const after = { tls: { names: ["b.internal"] }, instance: { roots: ["/a", "/b"] } };
    expect(() => renderChecked(before, after)).toThrow(ExitError);
  });
});

const CONFIG = "/etc/claude-rc-launcher/config.toml";
const BASE = [
  'mode = "node"',
  "",
  "[instance]",
  'service_user = "dev"',
  "",
  "[tls]",
  'names = ["10.0.0.9"]',
  "",
  "[[node_auth.hub_key]]",
  'public_key = "k1"',
  "",
].join("\n");

/** The answer of a privileged command: it fails when the test asks for it, and it works otherwise. */
function answerSudo(
  args: string[],
  opts: { failRestart?: boolean; failCopy?: boolean; failWrite?: boolean; journal?: string },
) {
  const failed = { code: 1, stdout: "", stderr: "no" };
  if (args[0] === "systemctl" && opts.failRestart) return failed;
  if (args[0] === "cp" && opts.failCopy) return failed;
  if (args[0] === "tee" && opts.failWrite) return failed;
  if (args[0] === "journalctl") return { code: 0, stdout: `${opts.journal ?? ""}\n`, stderr: "" };
  return { code: 0, stdout: "", stderr: "" };
}

function fake(
  files: Record<string, string> = { [CONFIG]: BASE },
  opts: {
    platform?: string;
    noSystemctl?: boolean;
    failRestart?: boolean;
    inactive?: boolean;
    failCopy?: boolean;
    failWrite?: boolean;
    journal?: string;
  } = {},
) {
  const calls: string[] = [];
  let clock = 0;
  const store = { ...files };
  const sys: Sys = {
    platform: opts.platform ?? "linux",
    arch: "x64",
    isRoot: () => false,
    hasCommand: (name) => !(opts.noSystemctl && name === "systemctl"),
    localAddresses: () => [],
    exists: (file) => file in store,
    run(args) {
      calls.push(`run ${args.join(" ")}`);
      return { code: opts.inactive && args[1] === "is-active" ? 3 : 0, stdout: "" };
    },
    sudo(args, input) {
      calls.push(args.join(" "));
      if (args[0] === "tee") store[args[1]] = String(input);
      if (args[0] === "cp") store[args[3]] = store[args[2]] ?? "";
      return answerSudo(args, opts);
    },
    readFile: (file) => new TextEncoder().encode(store[file] ?? ""),
    writeTemp: () => "",
    removeTemp: () => {},
    fetch: (() => {
      throw new Error("no network");
    }) as unknown as typeof fetch,
    sleep: async () => {},
    now: () => (clock += 1000),
  };
  const credsFile = path.join(mkdtempSync(path.join(os.tmpdir(), "rc-roots-")), "none.json");
  const env: Env = { credsFile, open: () => Promise.resolve(), readLine: () => Promise.resolve(""), sys };
  const out: string[] = [];
  const err: string[] = [];
  const run = async (...argv: string[]) => ({
    code: await main(argv, { out: (line) => out.push(line), err: (line) => err.push(line) }, env),
  });
  return { run, out, err, calls, store };
}

const rootsOf = (text: string | undefined) =>
  (Bun.TOML.parse(text ?? "") as { instance?: { roots?: string[] } }).instance?.roots;
const ONE = 'mode = "node"\n[instance]\nroots = ["/a"]\n';
const TWO = 'mode = "node"\n[instance]\nroots = ["/a", "/b"]\n';

describe("node roots command", () => {
  test("list prints the roots, marks the default and prints JSON", async () => {
    const roots = fake({ [CONFIG]: TWO });
    expect((await roots.run("node", "roots", "list")).code).toBe(0);
    expect(roots.out).toEqual(["/a", "/b"]);
    const json = fake({ [CONFIG]: TWO });
    await json.run("node", "roots", "list", "--json");
    expect(json.out).toEqual(['["/a","/b"]']);
    const none = fake({ [CONFIG]: 'mode = "node"\n' });
    await none.run("node", "roots", "list");
    expect(none.out).toEqual(["/root (default)"]);
    expect(none.calls).toEqual([]);
  });

  test("the first add keeps the default root, writes a backup, writes the file and restarts", async () => {
    const rig = fake();
    expect((await rig.run("node", "roots", "add", "/srv/p")).code).toBe(0);
    expect(rig.out).toContain("roots was not set: kept /home/dev as the first root");
    expect(rig.out).toContain(`added /srv/p to the roots of ${CONFIG}`);
    expect(rootsOf(rig.store[CONFIG])).toEqual(["/home/dev", "/srv/p"]);
    expect((Bun.TOML.parse(rig.store[CONFIG]) as { tls: unknown }).tls).toEqual({ names: ["10.0.0.9"] });
    expect(rig.store[`${CONFIG}.bak`]).toBe(BASE);
    expect(rig.calls.filter((call) => !call.startsWith("run "))).toEqual([
      `cp -p ${CONFIG} ${CONFIG}.bak`,
      `tee ${CONFIG}`,
      "systemctl restart claude-rc-launcher",
    ]);
  });

  test("add of an existing root changes nothing", async () => {
    const rig = fake({ [CONFIG]: ONE });
    expect((await rig.run("node", "roots", "add", "/a/")).code).toBe(0);
    expect(rig.out).toEqual(["/a is already a root"]);
    expect(rig.calls).toEqual([]);
  });

  test("remove of the last root exits 1 and writes nothing", async () => {
    const rig = fake({ [CONFIG]: ONE });
    expect((await rig.run("node", "roots", "remove", "/a")).code).toBe(1);
    expect(rig.calls).toEqual([]);
  });

  test("remove drops one root and restarts", async () => {
    const rig = fake({ [CONFIG]: TWO });
    expect((await rig.run("node", "roots", "remove", "/a")).code).toBe(0);
    expect(rig.out).toEqual([`removed /a from the roots of ${CONFIG}`]);
    expect(rootsOf(rig.store[CONFIG])).toEqual(["/b"]);
    expect(rig.calls).toContain("systemctl restart claude-rc-launcher");
  });

  test("--no-restart skips the restart and prints a reminder", async () => {
    const rig = fake();
    expect((await rig.run("node", "roots", "add", "/srv/p", "--no-restart")).code).toBe(0);
    expect(rig.calls.some((call) => call.startsWith("systemctl"))).toBe(false);
    expect(rig.out).toContain("the service was not restarted. Run: sudo systemctl restart claude-rc-launcher");
  });

  test("a failing restart exits 1 and says that the file was changed", async () => {
    const rig = fake(undefined, { failRestart: true });
    expect((await rig.run("node", "roots", "add", "/srv/p")).code).toBe(1);
    expect(rig.err.join("\n")).toContain("was changed, but the service did not restart");
    expect(rootsOf(rig.store[CONFIG])).toEqual(["/home/dev", "/srv/p"]);
  });

  test("a service that does not stay active after the restart exits 1 and points to the backup", async () => {
    const rig = fake(undefined, { inactive: true });
    expect((await rig.run("node", "roots", "add", "/srv/p")).code).toBe(1);
    expect(rig.err.join("\n")).toContain(`did not become active and stay active`);
    expect(rig.err.join("\n")).toContain(`${CONFIG}.bak`);
    expect(rig.calls).toContain("journalctl -u claude-rc-launcher -n 15 --no-pager");
  });

  test("a healthy restart checks that the service is active", async () => {
    const rig = fake();
    expect((await rig.run("node", "roots", "add", "/srv/p")).code).toBe(0);
    expect(rig.calls).toContain("run systemctl is-active claude-rc-launcher");
  });

  test("a missing file exits 1, and --config reads another file", async () => {
    const rig = fake({ "/tmp/x.toml": 'mode = "node"\n[instance]\nroots = ["/z"]\n' });
    expect((await rig.run("node", "roots", "list")).code).toBe(1);
    expect(rig.err.join("\n")).toContain("no node configuration at");
    expect((await rig.run("node", "roots", "list", "--config", "/tmp/x.toml")).code).toBe(0);
    expect(rig.out).toEqual(["/z"]);
  });

  test("a wrong command prints the usage and exits 1", async () => {
    const rig = fake();

    for (const args of [["add"], ["add", "/a", "/b"], ["nope"], []]) {
      expect((await rig.run("node", "roots", ...args)).code).toBe(1);
    }

    expect(rig.err.join("\n")).toContain("usage: claude-rc node roots list | add <dir> | remove <dir>");
    expect((await rig.run("node", "roots", "list", "--url", "x")).code).toBe(1);
    expect(rig.err.join("\n")).toContain("does not apply");
    expect(rig.calls).toEqual([]);
  });

  test("a relative folder is rejected before the file is touched", async () => {
    const rig = fake();
    expect((await rig.run("node", "roots", "add", "srv/p")).code).toBe(1);
    expect(rig.calls).toEqual([]);
  });

  test("it works on Linux only, and add needs systemctl", async () => {
    const mac = fake(undefined, { platform: "darwin" });
    expect((await mac.run("node", "roots", "list")).code).toBe(1);
    const nosys = fake(undefined, { noSystemctl: true });
    expect((await nosys.run("node", "roots", "add", "/srv/p")).code).toBe(1);
    expect((await nosys.run("node", "roots", "add", "/srv/p", "--no-restart")).code).toBe(0);
  });
});

describe("node roots command: texts", () => {
  const failureOf = async (rig: ReturnType<typeof fake>, ...args: string[]) => {
    const result = await rig.run("node", "roots", ...args);
    return [result.code, rig.err.at(-1)];
  };

  test("the checks name what is wrong", async () => {
    expect(await failureOf(fake(undefined, { platform: "darwin" }), "list")).toEqual([
      1,
      "node roots works on Linux with systemd only (this is darwin)",
    ]);
    expect(await failureOf(fake(undefined, { noSystemctl: true }), "add", "/srv/p")).toEqual([
      1,
      "systemctl was not found. The node runs as a systemd service",
    ]);
    expect(await failureOf(fake(), "list", "--config", "rel.toml")).toEqual([
      1,
      "--config must be an absolute path: rel.toml",
    ]);
    expect(await failureOf(fake({}), "list")).toEqual([
      1,
      `no node configuration at ${CONFIG}. Run this on a node, or pass --config <file>`,
    ]);
    expect(await failureOf(fake(), "add", "srv/p")).toEqual([1, 'the folder must be an absolute path: "srv/p"']);
    expect(await failureOf(fake(), "add", "/a/../b")).toEqual([1, 'the folder must not contain "..": /a/../b']);
  });

  test("a file that is not TOML is named", async () => {
    const rig = fake({ [CONFIG]: "this is = = not toml" });
    const [code, message] = await failureOf(rig, "list");
    expect(code).toBe(1);
    expect(message).toStartWith(`cannot read ${CONFIG}: `);
  });

  test("remove names a folder that is not a root", async () => {
    expect(await failureOf(fake({ [CONFIG]: TWO }), "remove", "/c")).toEqual([1, "/c is not a root of this node"]);
    expect(await failureOf(fake({ [CONFIG]: ONE }), "remove", "/a")).toEqual([
      1,
      "/a is the last root. The node needs at least one root",
    ]);
  });

  test("a failed backup or write names the file", async () => {
    expect(await failureOf(fake(undefined, { failCopy: true }), "add", "/srv/p")).toEqual([
      1,
      `backing up ${CONFIG} failed`,
    ]);
    const write = fake(undefined, { failWrite: true });
    expect(await failureOf(write, "add", "/srv/p")).toEqual([1, `writing ${CONFIG} failed`]);
  });

  test("a folder that does not exist on this machine is a warning, and the order of the lines is fixed", async () => {
    const rig = fake({ [CONFIG]: ONE });
    await rig.run("node", "roots", "add", "/srv/p");
    expect(rig.out).toEqual([
      "warning: /srv/p does not exist on this machine",
      `added /srv/p to the roots of ${CONFIG}`,
    ]);
  });

  test("a failing restart and a service that does not stay active give the hand command", async () => {
    const hand = "sudo systemctl restart claude-rc-launcher";
    expect(await failureOf(fake({ [CONFIG]: TWO }, { failRestart: true }), "remove", "/a")).toEqual([
      1,
      `${CONFIG} was changed, but the service did not restart. Run: ${hand}`,
    ]);
    const inactive = fake({ [CONFIG]: TWO }, { inactive: true, journal: "startup failed" });
    expect(await failureOf(inactive, "remove", "/a")).toEqual([
      1,
      `${CONFIG} was changed, but claude-rc-launcher did not become active and stay active within 30 seconds. The old file is at ${CONFIG}.bak. To restore it, run: sudo cp -p ${CONFIG}.bak ${CONFIG} && ${hand}`,
    ]);
    expect(inactive.out).toEqual([`removed /a from the roots of ${CONFIG}`, "startup failed"]);
  });
});
