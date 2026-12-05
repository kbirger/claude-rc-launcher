import { describe, expect, spyOn, test } from "bun:test";
import type { Config } from "../../../src/config/parse";
import { NodeEvents } from "../../../src/hosts/NodeEvents";
import { linuxDriver } from "../../../src/platform/linux";
import { realLinuxSshParts } from "../../../src/platform/linux/wiring";
import { HostPlatform } from "../../../src/shared/HostPlatform";
import type { NodeSshOptions } from "../../../src/ssh";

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

describe("realLinuxSshParts", () => {
  const options = (extra: Partial<NodeSshOptions>) =>
    ({ cfg: { scope: "user" } as Config, events: new NodeEvents(), ...extra }) as NodeSshOptions;

  test("without values it gives the live folder of the machine", () => {
    expect(realLinuxSshParts(options({})).dir).toBe("/run/claude-rc-ssh");
  });

  test("a given folder and deployer win", () => {
    const deploySkill = () => Promise.resolve("unchanged" as const);
    const parts = realLinuxSshParts(options({ dir: "/tmp/other", deploySkill }));
    expect(parts.dir).toBe("/tmp/other");
    expect(parts.deploySkill).toBe(deploySkill);
  });
});

describe("linuxDriver", () => {
  test("a host without procfs, such as macOS, has no background platform", () => {
    expect(linuxDriver(cfg, HostPlatform.of("darwin")).backgroundPlatform).toBeUndefined();
  });

  test("a Linux host has a background platform", () => {
    expect(linuxDriver(cfg, HostPlatform.of("linux")).backgroundPlatform).toBeDefined();
  });

  test("it can run commands as an instance user", () => {
    expect(typeof linuxDriver(cfg).identityFor).toBe("function");
  });

  test("dirOwner and identityFor share one resolution of the dir owner", async () => {
    const driver = linuxDriver(cfg);
    driver.instances();
    // The resolution reads the uid of the process once. Nothing else in these calls reads it.
    const getuid = spyOn(process, "getuid");

    try {
      const first = driver.dirOwner();
      await driver.identityFor?.();
      await driver.identityFor?.();
      expect(driver.dirOwner()).toBe(first);
      expect(getuid).toHaveBeenCalledTimes(1);
    } finally {
      getuid.mockRestore();
    }
  });

  test("with the service user root, the default identity runs as the node itself", async () => {
    const driver = linuxDriver(cfg);
    driver.instances();
    const { identityFor } = driver;

    expect(await identityFor?.()).toEqual({ home: "/root", path: "/usr/bin" });
  });

  test("its instances can trust a folder, so its cloner has a trust step", () => {
    const instances = linuxDriver(cfg).instances();

    expect(typeof instances.trustFolder).toBe("function");
  });

  test("it builds one updater only, so a process never holds two update locks", () => {
    const driver = linuxDriver(cfg);
    driver.updater({});

    expect(() => driver.updater({})).toThrow("the updater of this process exists already");
  });

  test("each factory works one time", () => {
    const driver = linuxDriver(cfg, HostPlatform.of("linux"));

    for (const name of ["instances", "clientVersions", "backgroundPlatform"] as const) {
      driver[name]?.();
      expect(() => driver[name]?.()).toThrow(`${name} was already created`);
    }
  });

  test("it has no Windows service definition", () => {
    expect("definition" in linuxDriver(cfg)).toBe(false);
  });
});
