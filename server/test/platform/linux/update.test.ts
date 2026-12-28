import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BlueprintIo } from "../../../src/platform/linux/authentikupdate";
import {
  clientsOf,
  createServiceUpdater,
  findClients,
  readBackLimit,
  serviceLayout,
  watchdogScript,
} from "../../../src/platform/linux/update";
import type { ServiceLayout, UpdateEnv } from "../../../src/platform/linux/update";
import { sha256 } from "../../../src/updates/release";
import type { RunResult } from "../../../src/updates/release";
import { createClientVersions, UpdateRefused } from "../../../src/updates/updater";
import { fakeTimers } from "../../faketimers";
import { rejection, defined, requestUrl } from "../../support";

const BASE = "https://github.com/kbirger/claude-rc-launcher/releases";
const BIN = "/usr/local/bin/claude-rc-launcher";
const HELPER = "/usr/local/libexec/claude-rc-elevate";
const UNIT_PATH = "/etc/systemd/system/claude-rc-launcher.service";
const enc = (item: string) => new TextEncoder().encode(item);
const dec = (uint8Array: Uint8Array) => new TextDecoder().decode(uint8Array);

describe("findClients", () => {
  const fs = (files: string[], links: Record<string, string> = {}) => ({
    exists: (file: string) => files.includes(file) || file in links,
    realpath: (file: string) => links[file] ?? file,
  });

  test("a registered symlink gives the real path, once", () => {
    const sys = fs(["/usr/bin/claude-rc"], { "/opt/link/claude-rc": "/usr/bin/claude-rc" });
    expect(findClients({ ...sys, pathEnv: "/usr/bin", homes: [], registered: ["/opt/link/claude-rc"] })).toEqual([
      "/usr/bin/claude-rc",
    ]);
  });
  test("an entry that trustedClient refuses is dropped, but the scan still finds the same file", () => {
    const sys = fs(["/opt/a/claude-rc", "/usr/bin/claude-rc"]);
    const seen: string[] = [];

    const trustedClient = (entry: string) => {
      seen.push(entry);
      return false;
    };

    expect(
      findClients({
        ...sys,
        pathEnv: "/usr/bin",
        homes: [],
        registered: ["/opt/a/claude-rc", "/usr/bin/claude-rc"],
        trustedClient,
      }),
    ).toEqual(["/usr/bin/claude-rc"]);
    expect(seen).toEqual(["/opt/a/claude-rc", "/usr/bin/claude-rc"]);
  });
  test("an empty registry falls back to the scan", () => {
    const sys = fs(["/usr/bin/claude-rc"]);
    expect(findClients({ ...sys, pathEnv: "/usr/bin", homes: [], registered: [] })).toEqual(["/usr/bin/claude-rc"]);
  });
  test("registered paths come first, then scanned ones, each real file once", () => {
    const sys = fs(["/opt/a/claude-rc", "/usr/bin/claude-rc", "/root/.local/bin/claude-rc"]);
    expect(
      findClients({
        ...sys,
        pathEnv: "/usr/bin",
        homes: ["/root"],
        registered: ["/opt/a/claude-rc", "/usr/bin/claude-rc", "/gone/claude-rc"],
      }),
    ).toEqual(["/opt/a/claude-rc", "/usr/bin/claude-rc", "/root/.local/bin/claude-rc"]);
  });
  test("finds the first copy on PATH, like which", () => {
    const sys = fs(["/usr/bin/claude-rc", "/bin/claude-rc"]);
    expect(findClients({ ...sys, pathEnv: "/usr/local/bin::/usr/bin:/bin", homes: [] })).toEqual([
      "/usr/bin/claude-rc",
    ]);
  });

  test("finds a copy in ~/.local/bin of a home", () => {
    const sys = fs(["/home/svc/.local/bin/claude-rc"]);
    expect(findClients({ ...sys, pathEnv: "/usr/bin", homes: ["/home/svc", "/root"] })).toEqual([
      "/home/svc/.local/bin/claude-rc",
    ]);
  });

  test("no copy is an empty list", () => {
    expect(findClients({ ...fs([]), pathEnv: "/usr/bin:/bin", homes: ["/home/svc", "/root"] })).toEqual([]);
  });

  test("two different copies are both returned", () => {
    const sys = fs(["/usr/local/bin/claude-rc", "/root/.local/bin/claude-rc"]);
    expect(findClients({ ...sys, pathEnv: "/usr/local/bin", homes: ["/home/svc", "/root"] })).toEqual([
      "/usr/local/bin/claude-rc",
      "/root/.local/bin/claude-rc",
    ]);
  });

  test("a symlink pair gives one entry, the real file", () => {
    const sys = fs(["/usr/local/bin/claude-rc"], {
      "/usr/bin/claude-rc": "/usr/local/bin/claude-rc",
      "/root/.local/bin/claude-rc": "/usr/local/bin/claude-rc",
    });
    expect(findClients({ ...sys, pathEnv: "/usr/bin", homes: ["/root"] })).toEqual(["/usr/local/bin/claude-rc"]);
  });

  test("a home on PATH is not counted twice", () => {
    const sys = fs(["/home/svc/.local/bin/claude-rc"]);
    expect(findClients({ ...sys, pathEnv: "/home/svc/.local/bin:/usr/bin", homes: ["/home/svc", "/root"] })).toEqual([
      "/home/svc/.local/bin/claude-rc",
    ]);
  });
});

/** The installed files of the fake machine: the service and its unit at the layout, and the client copies. */
function installedFiles(layout: ServiceLayout, service: string, clients: Record<string, string>) {
  const files = new Map<string, Uint8Array>();
  files.set(layout.bin, enc(service));
  files.set(layout.unitPath, enc("[Unit]"));
  for (const [entry, value] of Object.entries(clients)) files.set(entry, enc(value));
  return files;
}

/** A machine in memory. Binaries are text: "service <v>", "client <v>" or "broken". */
function fakeMachine(
  options: {
    service?: string;
    clients?: Record<string, string>;
    links?: Record<string, string>;
    release?: { service: string; client: string; helper?: string; blueprint?: boolean };
    /** The installed helper: "helper <v>" or "broken". Without it the node has no helper. */
    helper?: string;
    /** Default: the system layout. */
    layout?: ServiceLayout;
    overrides?: Partial<UpdateEnv>;
  } = {},
) {
  const layout = options.layout ?? serviceLayout("system", "/root");
  const files = installedFiles(layout, options.service ?? "service 1.0.0", options.clients ?? {});
  const links = options.links ?? {};
  const rel = options.release ?? { service: "service 2.0.0", client: "client 2.0.0" };
  const assets: Record<string, Uint8Array> = {
    "claude-rc-launcher-linux-x64": enc(rel.service),
    "claude-rc-linux-x64": enc(rel.client),
  };
  if (rel.helper !== undefined) assets["claude-rc-elevate-linux-x64"] = enc(rel.helper);

  if (rel.blueprint) {
    assets["claude-rc-sudo-blueprint.yaml"] = enc("blueprint v2");
    assets["claude-rc-sudo-blueprint.expect.json"] = enc('{"version":1,"objects":[]}');
  }

  if (options.helper !== undefined) files.set(HELPER, enc(options.helper));
  const sums = Object.entries(assets)
    .map(([count, uint8Array]) => `${sha256(uint8Array)}  ${count}`)
    .join("\n");
  const requested: string[] = [];
  const calls: string[][] = [];
  const scripts: string[] = [];
  const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
  const fail = (stderr: string): RunResult => ({ code: 1, stdout: "", stderr });
  const segfault: RunResult = { code: 139, stdout: "", stderr: "segfault" };

  const copyFile = (rest: string[]) => {
    if (!files.has(rest[1])) return fail("no such file");
    files.set(rest[2], defined(files.get(rest[1])));
    return ok();
  };

  // The file commands of the fake: `install`, `cp`, `mv` and `rm`, by name.
  const fileCommands = new Map<string, (rest: string[]) => RunResult>([
    [
      "install",
      (rest) => {
        files.set(rest[3], defined(files.get(rest[2])));
        return ok();
      },
    ],
    ["cp", copyFile],
    [
      "mv",
      (rest) => {
        const copied = copyFile(rest);
        if (copied.code === 0) files.delete(rest[1]);
        return copied;
      },
    ],
    [
      "rm",
      (rest) => {
        files.delete(rest[1]);
        return ok();
      },
    ],
  ]);

  /** A fake binary is a file with the text `<kind> <version>`. `<binary> version` answers for a helper. */
  const helperVersion = (cmd: string) => {
    const response = files.get(cmd);
    if (!response) return fail("not found");
    const [kind, value] = dec(response).split(" ");
    return kind === "helper" ? ok(`${value}\n`) : segfault;
  };

  /** `<binary> --version` answers for a client and for a service. */
  const binaryVersion = (cmd: string) => {
    const response = files.get(cmd);
    if (!response) return fail("not found");
    const [kind, value] = dec(response).split(" ");
    if (kind === "client") return ok(`claude-rc ${value}\n`);
    if (kind === "service") return ok(`claude-rc-launcher ${value}\n`);
    return segfault;
  };

  const env: UpdateEnv = {
    platform: "linux",
    arch: "x64",
    execPath: layout.bin,
    version: "1.0.0",
    layout,
    pathEnv: "/usr/local/bin:/usr/bin:/bin",
    homes: ["/home/svc", "/root"],
    exists: (file) => files.has(file) || (file in links && files.has(links[file])),
    readFile: (file) => {
      const response = files.get(links[file] ?? file);
      if (!response) throw new Error(`ENOENT ${file}`);
      return response;
    },
    realpath: (file) => links[file] ?? file,
    fetch: ((url: string | URL | Request) => {
      const entry = requestUrl(url);
      requested.push(entry);
      const name = defined(entry.split("/").pop());
      if (name === "SHA256SUMS") return Promise.resolve(new Response(sums));
      const uint8Array = assets[name] as Uint8Array<ArrayBuffer> | undefined;
      return Promise.resolve(uint8Array ? new Response(uint8Array) : new Response("missing", { status: 404 }));
    }) as unknown as typeof fetch,
    run(args) {
      calls.push(args);
      const [cmd, ...rest] = args;
      const fileCommand = fileCommands.get(cmd);
      if (fileCommand) return fileCommand(rest);
      if (rest[0] === "version") return helperVersion(cmd);
      if (rest[0] === "--version") return binaryVersion(cmd);
      return fail(`unexpected ${args.join(" ")}`);
    },
    writeTemp(name, data) {
      const entry = `/tmp/fake/${name}-${calls.length}`;
      files.set(entry, data);
      return entry;
    },
    removeTemp(file) {
      files.delete(file);
    },
    startWatchdog(script) {
      scripts.push(script);
    },
    ...options.overrides,
  };
  const text = (entry: string) => (files.has(entry) ? dec(defined(files.get(entry))) : undefined);
  return { env, files, text, requested, calls, scripts };
}

async function refused(promise: Promise<unknown>): Promise<UpdateRefused> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof UpdateRefused) return error;
    throw error;
  }

  throw new Error("expected UpdateRefused");
}

describe("createServiceUpdater refusals", () => {
  const cases: [string, Partial<UpdateEnv>][] = [
    ["execPath is not the installed binary", { execPath: "/home/me/src/server/src/index.ts" }],
    ["a user-scope service runs from the system binary", { layout: serviceLayout("user", "/home/svc") }],
    ["platform is not linux", { platform: "darwin" }],
  ];

  for (const [name, overrides] of cases) {
    test(`409 when ${name}, before any download`, async () => {
      const machine = fakeMachine({ overrides });
      const updateRefused = await refused(createServiceUpdater(machine.env).run());
      expect(updateRefused.status).toBe(409);
      expect(machine.requested).toEqual([]);
      expect(machine.text(BIN)).toBe("service 1.0.0");
    });
  }

  test("409 when the unit file is missing", async () => {
    const machine = fakeMachine();
    machine.files.delete(UNIT_PATH);
    const updateRefused = await refused(createServiceUpdater(machine.env).run());
    expect(updateRefused.status).toBe(409);
    expect(updateRefused.message).toContain(UNIT_PATH);
    expect(machine.requested).toEqual([]);
  });

  for (const bad of ["latest", "v1.0.0/../../x", "v1.2", "v1.2.3\n", ""]) {
    test(`400 for release ${JSON.stringify(bad)} before any download`, async () => {
      const machine = fakeMachine();
      const updateRefused = await refused(createServiceUpdater(machine.env).run(bad));
      expect(updateRefused.status).toBe(400);
      expect(machine.requested).toEqual([]);
      expect(machine.calls).toEqual([]);
    });
  }
});

describe("createServiceUpdater run", () => {
  test("a new service binary: clients first, then the service, then the watchdog", async () => {
    const machine = fakeMachine({ clients: { "/usr/local/bin/claude-rc": "client 1.0.0" } });
    const updateReport = await createServiceUpdater(machine.env).run("v2.0.0");
    expect(updateReport).toEqual({
      status: "restarting",
      from: "1.0.0",
      to: "2.0.0",
      clients: [{ path: "/usr/local/bin/claude-rc", status: "updated", from: "1.0.0", to: "2.0.0" }],
    });
    expect(machine.requested.every((item) => item.startsWith(`${BASE}/download/v2.0.0/`))).toBe(true);
    expect(machine.text(BIN)).toBe("service 2.0.0");
    expect(machine.text(`${BIN}.prev`)).toBe("service 1.0.0");
    expect(machine.text("/usr/local/bin/claude-rc")).toBe("client 2.0.0");
    expect(machine.text("/usr/local/bin/claude-rc.prev")).toBe("client 1.0.0");
    // The client is replaced before the service.
    const mvs = machine.calls.filter((call) => call[0] === "mv").map((call) => call[3]);
    expect(mvs).toEqual(["/usr/local/bin/claude-rc", BIN]);
    expect(machine.scripts).toHaveLength(1);
    expect(machine.scripts[0]).toBe(watchdogScript({ bin: BIN, unit: "claude-rc-launcher", waitSeconds: 30 }));
  });

  test("no release means the latest release", async () => {
    const machine = fakeMachine();
    await createServiceUpdater(machine.env).run();
    expect(machine.requested.length).toBeGreaterThan(0);
    expect(machine.requested.every((item) => item.startsWith(`${BASE}/latest/download/`))).toBe(true);
  });

  test("the service is current and a client is old: clients-only, no watchdog", async () => {
    const machine = fakeMachine({
      service: "service 2.0.0",
      clients: { "/usr/local/bin/claude-rc": "client 1.0.0" },
      overrides: { version: "2.0.0" },
    });
    const updateReport = await createServiceUpdater(machine.env).run();
    expect(updateReport.status).toBe("clients-only");
    expect(updateReport.from).toBe("2.0.0");
    expect(updateReport.clients).toEqual([
      { path: "/usr/local/bin/claude-rc", status: "updated", from: "1.0.0", to: "2.0.0" },
    ]);
    expect(machine.scripts).toEqual([]);
    expect(machine.files.has(`${BIN}.prev`)).toBe(false);
  });

  test("everything current: up-to-date, nothing replaced", async () => {
    const machine = fakeMachine({
      service: "service 2.0.0",
      clients: { "/usr/local/bin/claude-rc": "client 2.0.0" },
      overrides: { version: "2.0.0" },
    });
    const updateReport = await createServiceUpdater(machine.env).run();
    expect(updateReport).toEqual({
      status: "up-to-date",
      from: "2.0.0",
      clients: [{ path: "/usr/local/bin/claude-rc", status: "up-to-date" }],
    });
    expect(machine.scripts).toEqual([]);
    expect(machine.calls.filter((call) => ["install", "cp", "mv"].includes(call[0]))).toEqual([]);
  });

  test("no client copy: the report has an empty list and the client asset is not downloaded", async () => {
    const machine = fakeMachine();
    const updateReport = await createServiceUpdater(machine.env).run();
    expect(updateReport.status).toBe("restarting");
    expect(updateReport.clients).toEqual([]);
    expect(machine.requested.some((item) => item.endsWith("/claude-rc-linux-x64"))).toBe(false);
  });

  test("a symlink pair is updated once, through the real file", async () => {
    const machine = fakeMachine({
      clients: { "/usr/local/bin/claude-rc": "client 1.0.0" },
      links: {
        "/usr/bin/claude-rc": "/usr/local/bin/claude-rc",
        "/root/.local/bin/claude-rc": "/usr/local/bin/claude-rc",
      },
      overrides: { pathEnv: "/usr/bin:/bin" },
    });
    const updateReport = await createServiceUpdater(machine.env).run();
    expect(updateReport.clients.map((clientResult) => clientResult.path)).toEqual(["/usr/local/bin/claude-rc"]);
    expect(
      machine.calls.filter((call) => call[0] === "install" && call[4] === "/usr/local/bin/claude-rc.new"),
    ).toHaveLength(1);
  });

  test("a client whose new file does not run is restored and failed, and the service is still updated", async () => {
    const machine = fakeMachine({
      clients: { "/usr/local/bin/claude-rc": "client 1.0.0" },
      release: { service: "service 2.0.0", client: "broken" },
    });
    const updateReport = await createServiceUpdater(machine.env).run();
    expect(updateReport.status).toBe("restarting");
    expect(updateReport.clients).toHaveLength(1);
    expect(updateReport.clients[0].status).toBe("failed");
    expect(updateReport.clients[0].error).toContain("--version");
    expect(machine.text("/usr/local/bin/claude-rc")).toBe("client 1.0.0");
    expect(machine.text(BIN)).toBe("service 2.0.0");
    expect(machine.scripts).toHaveLength(1);
  });

  test("the service is current and a client fails: failed, no watchdog", async () => {
    const machine = fakeMachine({
      service: "service 2.0.0",
      clients: { "/usr/local/bin/claude-rc": "client 1.0.0" },
      release: { service: "service 2.0.0", client: "broken" },
      overrides: { version: "2.0.0" },
    });
    const updateReport = await createServiceUpdater(machine.env).run();
    expect(updateReport.status).toBe("failed");
    expect(updateReport.error).toContain("/usr/local/bin/claude-rc");
    expect(machine.scripts).toEqual([]);
  });

  test("a checksum mismatch installs nothing and fails", async () => {
    const machine = fakeMachine();
    const realFetch = machine.env.fetch;
    machine.env.fetch = (async (url: string | URL | Request) =>
      requestUrl(url).endsWith("SHA256SUMS")
        ? new Response(`${"0".repeat(64)}  claude-rc-launcher-linux-x64`)
        : realFetch(url)) as typeof fetch;
    const updateReport = await createServiceUpdater(machine.env).run();
    expect(updateReport.status).toBe("failed");
    expect(updateReport.error).toContain("checksum");
    expect(machine.text(BIN)).toBe("service 1.0.0");
    expect(machine.scripts).toEqual([]);
  });

  test("a new service binary that does not run is restored and nothing restarts", async () => {
    const machine = fakeMachine({ release: { service: "broken", client: "client 2.0.0" } });
    const updateReport = await createServiceUpdater(machine.env).run();
    expect(updateReport.status).toBe("failed");
    expect(machine.text(BIN)).toBe("service 1.0.0");
    expect(machine.scripts).toEqual([]);
  });

  test("a watchdog that cannot start restores the service binary", async () => {
    const machine = fakeMachine({
      overrides: {
        startWatchdog: () => {
          throw new Error("systemd-run failed");
        },
      },
    });
    const updateReport = await createServiceUpdater(machine.env).run();
    expect(updateReport.status).toBe("failed");
    expect(updateReport.error).toContain("systemd-run failed");
    expect(machine.text(BIN)).toBe("service 1.0.0");
  });
});

describe("createServiceUpdater helper", () => {
  const stepsOf = () => {
    const steps: string[] = [];
    return { steps, hooks: { onStep: (item: { step: string }) => steps.push(item.step) } };
  };

  test("a node without the helper updates as before: no helper download, no helper field", async () => {
    const machine = fakeMachine({ clients: { "/usr/local/bin/claude-rc": "client 1.0.0" } });
    const recorder = stepsOf();
    const updateReport = await createServiceUpdater(machine.env, recorder.hooks).run("v2.0.0");
    expect(updateReport.status).toBe("restarting");
    expect("helper" in updateReport).toBe(false);
    expect(machine.requested.some((item) => item.endsWith("claude-rc-elevate-linux-x64"))).toBe(false);
    expect(recorder.steps).not.toContain("installing-helper");
  });

  describe("a user-scope service", () => {
    const layout = serviceLayout("user", "/home/svc");
    const userBin = "/home/svc/.local/bin/claude-rc-launcher";

    test("replaces its own binary and restarts through the user manager", async () => {
      const machine = fakeMachine({ layout });
      const updateReport = await createServiceUpdater(machine.env).run("v2.0.0");
      expect(updateReport.status).toBe("restarting");
      expect(machine.text(userBin)).toBe("service 2.0.0");
      expect(machine.text(`${userBin}.prev`)).toBe("service 1.0.0");
      expect(machine.scripts).toEqual([
        watchdogScript({ bin: userBin, unit: "claude-rc-launcher", waitSeconds: 30, userScope: true }),
      ]);
      expect(machine.scripts[0]).toStartWith('systemctl() { command systemctl --user "$@"; }\n');
    });

    test("skips the helper, which needs root, and downloads none", async () => {
      const machine = fakeMachine({
        layout,
        helper: "helper 1.0.0",
        release: { service: "service 2.0.0", client: "client 2.0.0", helper: "helper 2.0.0" },
      });
      const updateReport = await createServiceUpdater(machine.env).run("v2.0.0");
      expect(updateReport.status).toBe("restarting");
      expect(updateReport.helper).toEqual({
        status: "skipped",
        detail: `the helper needs root. Run: sudo ${userBin} elevate update`,
      });
      expect(machine.text(HELPER)).toBe("helper 1.0.0");
      expect(machine.requested.some((item) => item.endsWith("claude-rc-elevate-linux-x64"))).toBe(false);
    });

    test("without a helper, the report has no helper field", async () => {
      const updateReport = await createServiceUpdater(fakeMachine({ layout }).env).run("v2.0.0");
      expect("helper" in updateReport).toBe(false);
    });
  });

  test("the system watchdog script has no user manager shim", () => {
    expect(watchdogScript({ bin: BIN, unit: "claude-rc-launcher", waitSeconds: 30 })).not.toContain("--user");
  });

  test("the helper is installed after the clients and before the service", async () => {
    const machine = fakeMachine({
      clients: { "/usr/local/bin/claude-rc": "client 1.0.0" },
      helper: "helper 1.0.0",
      release: { service: "service 2.0.0", client: "client 2.0.0", helper: "helper 2.0.0" },
    });
    const recorder = stepsOf();
    const updateReport = await createServiceUpdater(machine.env, recorder.hooks).run("v2.0.0");
    expect(updateReport.status).toBe("restarting");
    expect(updateReport.helper).toEqual({ status: "updated", from: "1.0.0", to: "2.0.0" });
    expect(machine.text(HELPER)).toBe("helper 2.0.0");
    expect(machine.text(`${HELPER}.prev`)).toBe("helper 1.0.0");
    expect(recorder.steps.slice(recorder.steps.indexOf("installing-client"))).toEqual([
      "installing-client",
      "installing-helper",
      "installing",
      "restarting",
    ]);
    const mvs = machine.calls.filter((call) => call[0] === "mv").map((call) => call[3]);
    expect(mvs).toEqual(["/usr/local/bin/claude-rc", HELPER, BIN]);
  });

  test("the latest release: the new helper is checked without a tag", async () => {
    const machine = fakeMachine({
      helper: "helper 1.0.0",
      release: { service: "service 2.0.0", client: "client 2.0.0", helper: "helper 2.0.0" },
    });
    const updateReport = await createServiceUpdater(machine.env).run();
    expect(updateReport.helper?.status).toBe("updated");
  });

  test("only the helper changed: clients-only", async () => {
    const machine = fakeMachine({
      service: "service 2.0.0",
      helper: "helper 1.0.0",
      release: { service: "service 2.0.0", client: "client 2.0.0", helper: "helper 2.0.0" },
      overrides: { version: "2.0.0" },
    });
    const updateReport = await createServiceUpdater(machine.env).run();
    expect(updateReport.status).toBe("clients-only");
    expect(updateReport.helper?.status).toBe("updated");
    expect(machine.scripts).toEqual([]);
  });

  test("everything current including the helper: up-to-date", async () => {
    const machine = fakeMachine({
      service: "service 2.0.0",
      helper: "helper 2.0.0",
      release: { service: "service 2.0.0", client: "client 2.0.0", helper: "helper 2.0.0" },
      overrides: { version: "2.0.0" },
    });
    const updateReport = await createServiceUpdater(machine.env).run();
    expect(updateReport.status).toBe("up-to-date");
    expect(updateReport.helper).toEqual({ status: "up-to-date" });
  });

  test("a helper that does not run: failed, the service is untouched, the clients stay installed", async () => {
    const machine = fakeMachine({
      clients: { "/usr/local/bin/claude-rc": "client 1.0.0" },
      helper: "helper 1.0.0",
      release: { service: "service 2.0.0", client: "client 2.0.0", helper: "broken" },
    });
    const updateReport = await createServiceUpdater(machine.env).run("v2.0.0");
    expect(updateReport.status).toBe("failed");
    expect(updateReport.error).toContain("helper");
    expect(updateReport.helper?.status).toBe("failed");
    expect(machine.text(BIN)).toBe("service 1.0.0");
    expect(machine.text(HELPER)).toBe("helper 1.0.0");
    expect(machine.text("/usr/local/bin/claude-rc")).toBe("client 2.0.0");
    expect(machine.scripts).toEqual([]);
  });

  test("a bad helper checksum fails before anything is installed", async () => {
    const machine = fakeMachine({
      clients: { "/usr/local/bin/claude-rc": "client 1.0.0" },
      helper: "helper 1.0.0",
      release: { service: "service 2.0.0", client: "client 2.0.0", helper: "helper 2.0.0" },
    });
    const realFetch = machine.env.fetch;
    machine.env.fetch = (async (url: string | URL | Request) =>
      requestUrl(url).endsWith("claude-rc-elevate-linux-x64")
        ? new Response("tampered")
        : realFetch(url)) as typeof fetch;
    const updateReport = await createServiceUpdater(machine.env).run("v2.0.0");
    expect(updateReport.status).toBe("failed");
    expect(updateReport.error).toContain("checksum");
    expect(machine.text("/usr/local/bin/claude-rc")).toBe("client 1.0.0");
    expect(machine.text(BIN)).toBe("service 1.0.0");
  });
});

describe("createServiceUpdater lock", () => {
  test("a second run during the first gets 409", async () => {
    const machine = fakeMachine();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const realFetch = machine.env.fetch;
    machine.env.fetch = (async (url: string | URL | Request) => {
      await gate;
      return realFetch(url);
    }) as typeof fetch;
    const serviceUpdater = createServiceUpdater(machine.env);
    const first = serviceUpdater.run();
    const updateRefused = await refused(serviceUpdater.run());
    expect(updateRefused.status).toBe(409);
    release();
    expect((await first).status).toBe("restarting");
  });

  test("a run after a failed run works", async () => {
    const machine = fakeMachine();
    const realFetch = machine.env.fetch;
    let down = true;
    machine.env.fetch = (async (url: string | URL | Request) =>
      down ? new Response("x", { status: 503 }) : realFetch(url)) as typeof fetch;
    const serviceUpdater = createServiceUpdater(machine.env);
    expect((await serviceUpdater.run()).status).toBe("failed");
    down = false;
    expect((await serviceUpdater.run()).status).toBe("restarting");
  });

  test("a run after a refused run works", async () => {
    const machine = fakeMachine();
    const serviceUpdater = createServiceUpdater(machine.env);
    expect((await refused(serviceUpdater.run("latest"))).status).toBe(400);
    expect((await serviceUpdater.run()).status).toBe("restarting");
  });

  test("after restarting, the lock stays held until the service restarts", async () => {
    const machine = fakeMachine();
    const serviceUpdater = createServiceUpdater(machine.env);
    expect((await serviceUpdater.run()).status).toBe("restarting");
    expect((await refused(serviceUpdater.run())).status).toBe(409);
  });
});

describe("watchdogScript in a real shell", () => {
  function sandbox(mode: "never-active" | "active" | "restart-fails") {
    const dir = mkdtempSync(path.join(tmpdir(), "crl-watchdog-"));
    const bin = path.join(dir, "claude-rc-launcher");
    writeFileSync(bin, "new");
    writeFileSync(`${bin}.prev`, "old");
    const log = path.join(dir, "systemctl.log");
    const fake = path.join(dir, "fakebin");
    mkdirSync(fake);
    writeFileSync(
      path.join(fake, "systemctl"),
      `#!/bin/sh\necho "$*" >> '${log}'\ncase "$1" in is-active) ${mode === "active" ? "exit 0" : "exit 3"} ;; restart) ${mode === "restart-fails" ? "exit 1" : "exit 0"} ;; esac\nexit 0\n`,
    );
    chmodSync(path.join(fake, "systemctl"), 0o755);
    const run = () =>
      Bun.spawnSync(["sh", "-c", watchdogScript({ bin, unit: "claude-rc-launcher", waitSeconds: 2 })], {
        env: { PATH: `${fake}:${process.env.PATH}` },
      });
    const restarts = () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((part) => part === "restart claude-rc-launcher").length;
    return {
      dir,
      bin,
      run,
      restarts,
      cleanup: () => {
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  test("a service that never stays active gets the .prev binary back and a second restart", () => {
    const harness = sandbox("never-active");

    try {
      const syncSubprocess = harness.run();
      expect(syncSubprocess.exitCode).not.toBe(0);
      expect(readFileSync(harness.bin, "utf8")).toBe("old");
      expect(existsSync(`${harness.bin}.prev`)).toBe(false);
      expect(harness.restarts()).toBe(2);
    } finally {
      harness.cleanup();
    }
  }, 30_000);

  test("a first restart that fails puts the .prev binary back at once", () => {
    const harness = sandbox("restart-fails");

    try {
      const syncSubprocess = harness.run();
      expect(syncSubprocess.exitCode).not.toBe(0);
      expect(readFileSync(harness.bin, "utf8")).toBe("old");
      expect(existsSync(`${harness.bin}.prev`)).toBe(false);
    } finally {
      harness.cleanup();
    }
  }, 30_000);

  test("a service that stays active keeps the new binary", () => {
    const harness = sandbox("active");

    try {
      const syncSubprocess = harness.run();
      expect(syncSubprocess.exitCode).toBe(0);
      expect(readFileSync(harness.bin, "utf8")).toBe("new");
      expect(readFileSync(`${harness.bin}.prev`, "utf8")).toBe("old");
      expect(harness.restarts()).toBe(1);
    } finally {
      harness.cleanup();
    }
  }, 30_000);

  test("values are quoted for the shell", () => {
    const item = watchdogScript({ bin: "/tmp/a b'c", unit: "u", waitSeconds: 30 });
    expect(item).toContain(`'/tmp/a b'\\''c'`);
  });
});

describe("createClientVersions with clientsOf", () => {
  test("the Linux client lookup feeds the version lookup", async () => {
    const item = "/usr/local/bin/claude-rc";
    const entry = "/root/.local/bin/claude-rc";
    const answers: Record<string, string> = { [item]: "claude-rc 0.8.2\n", [entry]: "claude-rc 0.8.0\n" };
    const env = {
      pathEnv: "/usr/local/bin",
      homes: ["/root"],
      exists: (file: string) => file in answers,
      realpath: (file: string) => file,
      run: (args: string[]) => ({ code: 0, stdout: answers[args[0]] ?? "", stderr: "" }),
    } as unknown as UpdateEnv;
    expect(await createClientVersions(env, { clients: () => clientsOf(env) })()).toEqual([
      { path: item, version: "0.8.2" },
      { path: entry, version: "0.8.0" },
    ]);
  });
});

describe("createServiceUpdater hooks", () => {
  interface Step {
    step: string;
    to?: string;
    client?: string;
    detail?: string;
  }

  const rec = () => {
    const steps: Step[] = [];
    const lines: string[] = [];
    return {
      steps,
      lines,
      hooks: { onStep: (step: Step) => void steps.push(step), onLog: (item: string) => void lines.push(item) },
    };
  };

  const CL = "/usr/local/bin/claude-rc";

  test("a full update reports its steps in order, with the lines", async () => {
    const machine = fakeMachine({ clients: { [CL]: "client 1.0.0" } });
    const recorder = rec();
    await createServiceUpdater(machine.env, recorder.hooks).run();
    expect(recorder.steps).toEqual([
      { step: "downloading" },
      { step: "verifying" },
      { step: "installing-client", client: CL },
      { step: "installing" },
      { step: "restarting", to: "2.0.0" },
    ]);
    expect(recorder.lines).toContain("downloading claude-rc-launcher-linux-x64");
    expect(recorder.lines).toContain("sha256 matches SHA256SUMS");
    expect(recorder.lines).toContain("renamed the old binary to claude-rc-launcher.prev");
    expect(recorder.lines).toContain("new binary answers 2.0.0");
    expect(recorder.lines.at(-1)).toBe("starting the watchdog");
  });

  test("up-to-date ends with the step up-to-date, after downloading", async () => {
    const machine = fakeMachine({ service: "service 2.0.0", overrides: { version: "2.0.0" } });
    const recorder = rec();
    await createServiceUpdater(machine.env, recorder.hooks).run();
    expect(recorder.steps).toEqual([{ step: "downloading" }, { step: "verifying" }, { step: "up-to-date" }]);
  });

  test("a failed download is the step failed and a line with the same text", async () => {
    const machine = fakeMachine();
    machine.env.fetch = (() => Promise.resolve(new Response("no", { status: 404 }))) as unknown as typeof fetch;
    const recorder = rec();
    const updateReport = await createServiceUpdater(machine.env, recorder.hooks).run();
    expect(recorder.steps).toEqual([{ step: "downloading" }, { step: "failed", detail: updateReport.error }]);
    expect(recorder.lines.at(-1)).toBe(updateReport.error);
  });

  test("a failed --version check is the step failed", async () => {
    const machine = fakeMachine({ release: { service: "broken", client: "client 2.0.0" } });
    const recorder = rec();
    const updateReport = await createServiceUpdater(machine.env, recorder.hooks).run();
    expect(recorder.steps.map((step) => step.step)).toEqual(["downloading", "verifying", "installing", "failed"]);
    expect(recorder.steps.at(-1)).toEqual({ step: "failed", detail: updateReport.error });
    expect(recorder.lines.at(-1)).toBe(updateReport.error);
  });

  test("a failed rename is the step failed", async () => {
    const machine = fakeMachine();
    const run = machine.env.run.bind(machine.env);
    machine.env.run = (args, opts) =>
      args[0] === "mv" && args[1] === "-f" && args[2] === `${BIN}.new`
        ? { code: 1, stdout: "", stderr: "busy" }
        : run(args, opts);
    const recorder = rec();
    const updateReport = await createServiceUpdater(machine.env, recorder.hooks).run();
    expect(updateReport.status).toBe("failed");
    expect(recorder.steps.map((step) => step.step)).toEqual(["downloading", "verifying", "installing", "failed"]);
    expect(recorder.steps.at(-1)).toEqual({ step: "failed", detail: updateReport.error });
    expect(recorder.lines.at(-1)).toBe(updateReport.error);
  });

  test("a failed client does not stop the later steps", async () => {
    const machine = fakeMachine({
      clients: { [CL]: "client 1.0.0" },
      release: { service: "service 2.0.0", client: "broken" },
    });
    const recorder = rec();
    const updateReport = await createServiceUpdater(machine.env, recorder.hooks).run();
    expect(updateReport.status).toBe("restarting");
    expect(recorder.steps.map((step) => step.step)).toEqual([
      "downloading",
      "verifying",
      "installing-client",
      "installing",
      "restarting",
    ]);
    expect(recorder.lines.some((line) => line.includes(CL) && line.includes("--version"))).toBe(true);
  });
});

describe("createServiceUpdater authentik", () => {
  const SETTINGS = {
    folder: "/opt/authentik/blueprints/claude-rc",
    url: "https://auth.example.com",
    tokenFile: "/etc/claude-rc-launcher/updater.token",
  };

  const stepsOf = () => {
    const steps: string[] = [];
    return { steps, hooks: { onStep: (item: { step: string }) => steps.push(item.step) } };
  };

  /** A blueprint io whose authentik never answers, with the folder present or not. */
  const blueprintIo = (written: string[], folder = true): BlueprintIo => ({
    readFile: (file) => {
      if (file === SETTINGS.tokenFile) return enc("view\n");
      throw new Error("ENOENT");
    },
    writeFile: (file) => void written.push(file),
    rename: () => {},
    remove: () => {},
    exists: (file) => folder && file === SETTINGS.folder,
    mkdirp: () => {},
    fetch: (() => Promise.reject(new Error("connect ECONNREFUSED"))) as unknown as typeof fetch,
    sleep: () => Promise.resolve(),
    now: (() => {
      let clock = 0;
      return () => (clock += 10_000);
    })(),
  });

  test("without the settings: no authentik step, no blueprint download, no authentik field", async () => {
    const machine = fakeMachine({ release: { service: "service 2.0.0", client: "client 2.0.0", blueprint: true } });
    const recorder = stepsOf();
    const updateReport = await createServiceUpdater(machine.env, recorder.hooks).run("v2.0.0");
    expect(updateReport.status).toBe("restarting");
    expect("authentik" in updateReport).toBe(false);
    expect(recorder.steps).not.toContain("applying-authentik");
    expect(machine.requested.some((item) => item.includes("blueprint"))).toBe(false);
  });

  test("with the settings, the step runs after the helper and before the service", async () => {
    const written: string[] = [];
    const machine = fakeMachine({
      clients: { "/usr/local/bin/claude-rc": "client 1.0.0" },
      helper: "helper 1.0.0",
      release: { service: "service 2.0.0", client: "client 2.0.0", helper: "helper 2.0.0", blueprint: true },
      overrides: { authentik: SETTINGS, blueprintIo: blueprintIo(written, false) },
    });
    const recorder = stepsOf();
    const updateReport = await createServiceUpdater(machine.env, recorder.hooks).run("v2.0.0");
    expect(recorder.steps.slice(recorder.steps.indexOf("installing-client"))).toEqual([
      "installing-client",
      "installing-helper",
      "applying-authentik",
      "installing",
      "restarting",
    ]);
    expect(machine.requested.some((item) => item.endsWith("claude-rc-sudo-blueprint.yaml"))).toBe(true);
    expect(machine.requested.some((item) => item.endsWith("claude-rc-sudo-blueprint.expect.json"))).toBe(true);
    expect(updateReport.helper?.status).toBe("updated");
    expect(updateReport.authentik?.status).toBe("failed");
  });

  test("an authentik failure leaves the top-level status as it would be, and fills report.authentik", async () => {
    const written: string[] = [];
    const machine = fakeMachine({
      release: { service: "service 2.0.0", client: "client 2.0.0", blueprint: true },
      overrides: { authentik: SETTINGS, blueprintIo: blueprintIo(written, false) },
    });
    const updateReport = await createServiceUpdater(machine.env).run("v2.0.0");
    expect(updateReport.status).toBe("restarting");
    expect(updateReport.error).toBeUndefined();
    expect(updateReport.authentik?.error).toContain(SETTINGS.folder);
    expect(updateReport.authentik?.error).toContain("run authentik-setup --sudo --apply to repair it");
    expect(written).toEqual([]);
    expect(machine.text(BIN)).toBe("service 2.0.0");
    expect(machine.scripts).toHaveLength(1);
  });

  test("an authentik that does not answer ends within the limit and the update goes on", async () => {
    const written: string[] = [];
    const machine = fakeMachine({
      release: { service: "service 2.0.0", client: "client 2.0.0", blueprint: true },
      overrides: { authentik: SETTINGS, blueprintIo: blueprintIo(written) },
    });
    const updateReport = await createServiceUpdater(machine.env).run("v2.0.0");
    expect(updateReport.status).toBe("restarting");
    expect(updateReport.authentik?.status).toBe("failed");
    expect(updateReport.authentik?.error).toContain("ECONNREFUSED");
  });

  test("a blueprint that cannot be downloaded is an authentik failure, not an update failure", async () => {
    // The release has no blueprint files, so both downloads fail with a 404.
    const machine = fakeMachine({ overrides: { authentik: SETTINGS, blueprintIo: blueprintIo([]) } });
    const updateReport = await createServiceUpdater(machine.env).run("v2.0.0");
    expect(updateReport.status).toBe("restarting");
    expect(updateReport.authentik?.status).toBe("failed");
    expect(updateReport.authentik?.error).toContain("blueprint");
  });

  test("the installed agent of a release gets the blueprint of its own release after a start, and no other copy does", async () => {
    for (const [overrides, asks] of [
      [{ version: "2.0.0" }, true],
      [{ version: "2.0.0", execPath: "/tmp/claude-rc-launcher" }, false],
      [{ version: "dev" }, false],
    ] as const) {
      const timers = fakeTimers();
      const io = { ...blueprintIo([]), timers };
      const machine = fakeMachine({
        release: { service: "service 2.0.0", client: "client 2.0.0", blueprint: true },
        overrides: { authentik: SETTINGS, blueprintIo: io, ...overrides },
      });
      const updater = createServiceUpdater(machine.env);
      await updater.background?.start?.();
      expect(machine.requested).toEqual([]);
      await timers.advance(120_000);
      updater.background?.stop?.();
      const asked = machine.requested.some((item) => item.endsWith("v2.0.0/claude-rc-sudo-blueprint.yaml"));
      expect(asked).toBe(asks);
    }
  });

  test("the read-back limit is min(90 s, 150 s minus the time used), at least 5 s", () => {
    expect(readBackLimit(0)).toBe(90_000);
    expect(readBackLimit(60_000)).toBe(90_000);
    expect(readBackLimit(100_000)).toBe(50_000);
    expect(readBackLimit(149_000)).toBe(5_000);
    expect(readBackLimit(400_000)).toBe(5_000);
  });

  test("a slow update shortens the limit that the read-back gets", async () => {
    const run = async (stepMs: number) => {
      const io = blueprintIo([]);
      let clock = 0;
      io.now = () => (clock += stepMs);
      const machine = fakeMachine({
        release: { service: "service 2.0.0", client: "client 2.0.0", blueprint: true },
        overrides: { authentik: SETTINGS, blueprintIo: io },
      });
      return createServiceUpdater(machine.env).run("v2.0.0");
    };

    // The clock moves by this much at each read: the start, then the start of the read-back.
    expect((await run(1_000)).authentik?.error).toContain("after 90 seconds");
    expect((await run(100_000)).authentik?.error).toContain("after 50 seconds");
    expect((await run(300_000)).authentik?.error).toContain("after 5 seconds");
  });

  test("a helper download that fails gives a failed helper entry", async () => {
    // The node has the helper, and the release has no helper asset.
    const machine = fakeMachine({
      helper: "helper 1.0.0",
      release: { service: "service 2.0.0", client: "client 2.0.0" },
    });
    const updateReport = await createServiceUpdater(machine.env).run("v2.0.0");
    expect(updateReport.status).toBe("failed");
    expect(updateReport.helper?.status).toBe("failed");
    expect(updateReport.helper?.error).toBe(updateReport.error);
  });

  test("a failure of the service install still carries the authentik result", async () => {
    const machine = fakeMachine({
      release: { service: "broken", client: "client 2.0.0", blueprint: true },
      overrides: { authentik: SETTINGS, blueprintIo: blueprintIo([], false) },
    });
    const updateReport = await createServiceUpdater(machine.env).run("v2.0.0");
    expect(updateReport.status).toBe("failed");
    expect(updateReport.authentik?.status).toBe("failed");
  });
});

describe("createServiceUpdater hook safety and edge steps", () => {
  interface Step {
    step: string;
    to?: string;
    client?: string;
    detail?: string;
  }

  const rec = () => {
    const steps: Step[] = [];
    const lines: string[] = [];
    return {
      steps,
      lines,
      hooks: { onStep: (step: Step) => void steps.push(step), onLog: (item: string) => void lines.push(item) },
    };
  };

  const CL = "/usr/local/bin/claude-rc";
  const bad = {
    onStep() {
      throw new Error("step hook");
    },
    onLog() {
      throw new Error("log hook");
    },
  };

  test("hooks that throw change nothing: restarting, failed, and the lock is released", async () => {
    const machine = fakeMachine({ clients: { [CL]: "client 1.0.0" } });
    const updateReport = await createServiceUpdater(machine.env, bad).run();
    expect(updateReport.status).toBe("restarting");
    expect(machine.scripts).toHaveLength(1);
    expect(updateReport.clients[0].status).toBe("updated");

    const harness = fakeMachine({ release: { service: "broken", client: "client 2.0.0" } });
    const serviceUpdater = createServiceUpdater(harness.env, bad);
    expect((await serviceUpdater.run()).status).toBe("failed");
    expect((await serviceUpdater.run()).status).toBe("failed"); // not refused as busy
  });

  test("a non-refusal exception emits failed and is rethrown", async () => {
    const machine = fakeMachine();
    const recorder = rec();
    const rf = machine.env.readFile.bind(machine.env);

    machine.env.readFile = (value) => {
      if (value === BIN) throw new Error("disk gone");
      return rf(value);
    };

    expect((await rejection(createServiceUpdater(machine.env, recorder.hooks).run())).message).toContain("disk gone");
    expect(recorder.steps.at(-1)).toEqual({ step: "failed", detail: "disk gone" });
    expect(recorder.lines.at(-1)).toBe("disk gone");
  });

  test("a refusal and a busy run emit nothing", async () => {
    const recorder = rec();
    const machine = fakeMachine({ overrides: { platform: "darwin" } });
    await refused(createServiceUpdater(machine.env, recorder.hooks).run());
    const ok = fakeMachine();
    const serviceUpdater = createServiceUpdater(ok.env, recorder.hooks);
    await serviceUpdater.run();
    const count = recorder.steps.length;
    await refused(serviceUpdater.run()); // busy: the first run restarts and keeps the lock
    expect(recorder.steps.length).toBe(count);
    const h2 = rec();
    await refused(createServiceUpdater(fakeMachine().env, h2.hooks).run("bad"));
    expect(h2.steps).toEqual([]);
    expect(h2.lines).toEqual([]);
  });

  test("clients-only ends with the step up-to-date", async () => {
    const machine = fakeMachine({
      service: "service 2.0.0",
      clients: { [CL]: "client 1.0.0" },
      overrides: { version: "2.0.0" },
    });
    const recorder = rec();
    const updateReport = await createServiceUpdater(machine.env, recorder.hooks).run();
    expect(updateReport.status).toBe("clients-only");
    expect(recorder.steps.map((step) => step.step)).toEqual([
      "downloading",
      "verifying",
      "installing-client",
      "up-to-date",
    ]);
    expect(recorder.lines).toContain(`renamed the old client ${CL} to claude-rc.prev`);
    expect(recorder.lines).toContain(`new client ${CL} answers 2.0.0`);
  });

  test("the service is current and a client fails: the run ends failed", async () => {
    const machine = fakeMachine({
      service: "service 2.0.0",
      clients: { [CL]: "client 1.0.0" },
      release: { service: "service 2.0.0", client: "broken" },
      overrides: { version: "2.0.0" },
    });
    const recorder = rec();
    const updateReport = await createServiceUpdater(machine.env, recorder.hooks).run();
    expect(recorder.steps.map((step) => step.step)).toEqual([
      "downloading",
      "verifying",
      "installing-client",
      "failed",
    ]);
    expect(defined(recorder.steps.at(-1)).detail).toBe(updateReport.error);
  });

  test("a refused client write is logged and the run goes on", async () => {
    const machine = fakeMachine({ clients: { [CL]: "client 1.0.0" } });
    const run = machine.env.run.bind(machine.env);
    machine.env.run = (args, opts) =>
      args[0] === "install" && args[4] === `${CL}.new` ? { code: 1, stdout: "", stderr: "EACCES" } : run(args, opts);
    const recorder = rec();
    const updateReport = await createServiceUpdater(machine.env, recorder.hooks).run();
    expect(updateReport.status).toBe("restarting");
    expect(updateReport.clients[0].status).toBe("failed");
    expect(recorder.steps.map((step) => step.step)).toEqual([
      "downloading",
      "verifying",
      "installing-client",
      "installing",
      "restarting",
    ]);
    expect(recorder.lines.some((line) => line.includes(CL) && line.includes("EACCES"))).toBe(true);
  });

  test("a line is cut at 500 characters", async () => {
    const long = "a".repeat(600);
    const recorder = rec();
    const mm = fakeMachine({ overrides: { arch: "x64" } });
    mm.env.fetch = (() => {
      return Promise.reject(new Error(long));
    }) as unknown as typeof fetch;
    await createServiceUpdater(mm.env, recorder.hooks).run();
    const last = defined(recorder.lines.at(-1));
    expect(last.length).toBe(500);
    expect(last.endsWith("...")).toBe(true);
  });
});

describe("createServiceUpdater pinned edge behavior", () => {
  const CLIENT_PATH = "/usr/local/bin/claude-rc";

  const withMissingAsset = (machine: ReturnType<typeof fakeMachine>, asset: string) => {
    const realFetch = machine.env.fetch;
    machine.env.fetch = (async (url: string | URL | Request) =>
      requestUrl(url).endsWith(asset) ? new Response("missing", { status: 404 }) : realFetch(url)) as typeof fetch;
  };

  test("an unsupported CPU is refused with 409 before any download, and the lock is released", async () => {
    const machine = fakeMachine({ overrides: { arch: "ia32" } });
    const updater = createServiceUpdater(machine.env);
    const updateRefused = await refused(updater.run());
    expect(updateRefused.status).toBe(409);
    expect(updateRefused.message).toBe("unsupported CPU architecture: ia32");
    expect(machine.requested).toEqual([]);
    expect((await refused(updater.run())).message).toBe("unsupported CPU architecture: ia32");
  });

  test("a client asset that cannot be downloaded fails every client with the download error, and the service is updated", async () => {
    const machine = fakeMachine({ clients: { [CLIENT_PATH]: "client 1.0.0" } });
    withMissingAsset(machine, "claude-rc-linux-x64");
    const lines: string[] = [];
    const updateReport = await createServiceUpdater(machine.env, { onLog: (line) => lines.push(line) }).run("v2.0.0");
    expect(updateReport.status).toBe("restarting");
    expect(updateReport.clients).toHaveLength(1);
    expect(updateReport.clients[0].path).toBe(CLIENT_PATH);
    expect(updateReport.clients[0].status).toBe("failed");
    expect(updateReport.clients[0].error).toContain("HTTP 404");
    expect(machine.text(CLIENT_PATH)).toBe("client 1.0.0");
    expect(machine.text(BIN)).toBe("service 2.0.0");
    expect(lines.filter((line) => line.includes("HTTP 404"))).toHaveLength(1);
  });

  test("the authentik settings without a blueprint io give a failed authentik entry and a log line", async () => {
    const machine = fakeMachine({
      release: { service: "service 2.0.0", client: "client 2.0.0", blueprint: true },
      overrides: {
        authentik: { folder: "/opt/authentik/blueprints/claude-rc", url: "https://auth.example.com", tokenFile: "/t" },
      },
    });
    const lines: string[] = [];
    const updateReport = await createServiceUpdater(machine.env, { onLog: (line) => lines.push(line) }).run("v2.0.0");
    expect(updateReport.status).toBe("restarting");
    expect(updateReport.authentik).toEqual({
      status: "failed",
      error: "the authentik blueprint step has no disk and network",
    });
    expect(lines).toContain("authentik: the authentik blueprint step has no disk and network");
  });

  test("a failed service download is a failed report without clients", async () => {
    const machine = fakeMachine();
    withMissingAsset(machine, "claude-rc-launcher-linux-x64");
    const updateReport = await createServiceUpdater(machine.env).run("v2.0.0");
    expect(updateReport.status).toBe("failed");
    expect(updateReport.from).toBe("1.0.0");
    expect(updateReport.clients).toEqual([]);
    expect(updateReport.error).toContain("HTTP 404");
  });

  test("a service that does not answer --version fails the report and still carries the helper", async () => {
    const machine = fakeMachine({
      helper: "helper 1.0.0",
      release: { service: "broken", client: "client 2.0.0", helper: "helper 2.0.0" },
    });
    const updateReport = await createServiceUpdater(machine.env).run("v2.0.0");
    expect(updateReport.status).toBe("failed");
    expect(updateReport.helper?.status).toBe("updated");
    expect(updateReport.error).toBe(
      "the new service binary did not answer --version. The previous service binary was restored",
    );
  });
});
