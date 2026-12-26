import { describe, expect, test } from "bun:test";
import type { Config } from "../../../src/config/parse";
import { runAsPolicyFor } from "../../../src/instances";
import { linuxDriver, linuxMachine } from "../../../src/platform/linux";
import type { LinuxMachine } from "../../../src/platform/linux";
import { linuxSshParts, SESSION_TEST, stateFolder } from "../../../src/platform/linux/wiring";
import { HostPlatform } from "../../../src/shared/HostPlatform";
import type { Runner } from "../../../src/shared/runner";
import type { NodeSshOptions } from "../../../src/ssh";
import { testLinuxMachine } from "../../fakemachine";
import { newNodeBus } from "../../nodebus";

/** The run-as policy of `cfg`, with no person: only the ceiling applies. */
const ceilingOnly = (config: Config) => runAsPolicyFor(config, () => undefined);

const cfg = {
  mode: "node",
  name: "n",
  scope: "system",
  serviceUser: "root",
  serviceHome: "/root",
  servicePath: "/usr/bin",
  claudeBin: "/bin/claude",
  claudeRcArgs: [],
  namePrefix: "",
  roots: ["/srv"],
  unitDir: "/tmp/none",
} as unknown as Config;

describe("linuxSshParts", () => {
  const options = (extra: Partial<NodeSshOptions>) =>
    ({ cfg: { scope: "user" } as Config, events: newNodeBus(), ...extra }) as NodeSshOptions;

  test("without values it gives the live folder of the machine", () => {
    expect(linuxSshParts(options({ cfg: { scope: "system" } as Config })).dir).toBe("/run/claude-rc-ssh");
  });

  test("in user scope the folder is in the runtime folder of the account", () => {
    const runtime = process.env.XDG_RUNTIME_DIR ?? `/run/user/${String(process.getuid?.())}`;
    expect(linuxSshParts(options({})).dir).toBe(`${runtime.replace(/\/+$/, "")}/claude-rc-ssh`);
  });

  test("the machine gives the drivers the same folder as the SSH wiring", () => {
    const config = { ...cfg, scope: "user" } as Config;
    expect(linuxMachine(config).sshDir).toBe(linuxSshParts(options({ cfg: config })).dir);
  });

  test("a given folder and deployer win", () => {
    const deploySkill = () => Promise.resolve("unchanged" as const);
    const parts = linuxSshParts(options({ dir: "/tmp/other", deploySkill }));
    expect(parts.dir).toBe("/tmp/other");
    expect(parts.deploySkill).toBe(deploySkill);
  });

  test("the ssh config names the state folder of the node, or of the hub", () => {
    const node = { tls: { stateDir: "/var/lib/node", names: [] } };
    expect(stateFolder({ stateDir: "/var/lib/hub", node } as unknown as Config)).toBe("/var/lib/node");
    expect(stateFolder({ stateDir: "/var/lib/hub" } as Config)).toBe("/var/lib/hub");
  });

  test("the session test has no braces and no quotes", () => {
    expect(SESSION_TEST).toBe("test x$CLAUDE_RC_SSH_AGENT != x");
  });
});

describe("linuxMachine", () => {
  test("creating it reads no file and starts no process, and it gives the given host", () => {
    const host = HostPlatform.of("darwin");
    expect(linuxMachine(cfg, host).host).toBe(host);
  });
});

describe("linuxDriver", () => {
  const driverOn = (machine: Partial<LinuxMachine> = {}) =>
    linuxDriver(cfg, testLinuxMachine(machine), ceilingOnly(cfg));

  test("a host without procfs, such as macOS, has no background platform", () => {
    expect(driverOn({ host: HostPlatform.of("darwin") }).backgroundPlatform).toBeUndefined();
  });

  test("a Linux host has a background platform", () => {
    expect(driverOn({ host: HostPlatform.of("linux") }).backgroundPlatform).toBeDefined();
  });

  test("it can run commands as an instance user", () => {
    expect(typeof driverOn().identityFor).toBe("function");
  });

  test("dirOwner and identityFor share one resolution of the dir owner", async () => {
    let rootChecks = 0;
    const driver = driverOn({
      isRoot: () => {
        rootChecks++;
        return false;
      },
    });
    driver.instances();
    rootChecks = 0;
    const first = driver.dirOwner();
    await driver.identityFor?.();
    await driver.identityFor?.();
    expect(driver.dirOwner()).toBe(first);
    expect(rootChecks).toBe(1);
  });

  test("as root for another service user, the dir owner comes from `id` through the runner of the machine", async () => {
    const calls: string[][] = [];

    const run: Runner = (cmd, args) => {
      calls.push([cmd, ...args]);
      return Promise.resolve({ code: 0, stdout: args[0] === "-u" ? "1000\n" : "1001\n", stderr: "" });
    };

    const driver = linuxDriver(
      { ...cfg, serviceUser: "alice" },
      testLinuxMachine({ run, isRoot: () => true }),
      ceilingOnly({ ...cfg, serviceUser: "alice" }),
    );

    expect(await driver.dirOwner()).toEqual({ uid: 1000, gid: 1001 });
    expect(calls).toEqual([
      ["id", "-u", "alice"],
      ["id", "-g", "alice"],
    ]);
  });

  test("with the service user root, the default identity runs as the node itself", async () => {
    const driver = driverOn();
    driver.instances();
    const { identityFor } = driver;

    expect(await identityFor?.()).toEqual({ home: "/root", path: "/usr/bin" });
  });

  test("its instances can trust a folder, so its cloner has a trust step", () => {
    const instances = driverOn().instances();

    expect(typeof instances.trustFolder).toBe("function");
  });

  test("it gives the runners of the machine", () => {
    const machine = testLinuxMachine();
    const driver = linuxDriver(cfg, machine, ceilingOnly(cfg));

    expect([driver.run, driver.maintenanceSsh, driver.ssh]).toEqual([machine.run, machine.maintenanceSsh, machine.ssh]);
  });

  test("it builds one updater only, so a process never holds two update locks", () => {
    const driver = driverOn();
    driver.updater({});

    expect(() => driver.updater({})).toThrow("the updater of this process exists already");
  });

  test("each factory works one time", () => {
    const driver = driverOn({ host: HostPlatform.of("linux") });

    for (const name of ["instances", "clientVersions", "backgroundPlatform"] as const) {
      driver[name]?.();
      expect(() => driver[name]?.()).toThrow(`${name} was already created`);
    }
  });

  test("it has no Windows service definition", () => {
    expect("definition" in driverOn()).toBe(false);
  });
});
