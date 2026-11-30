import { describe, expect, test } from "bun:test";
import type { Instances } from "../../../src/instances/InstanceService";
import { LinuxBackground } from "../../../src/sessions/background/LinuxBackground";
import type { BackgroundCommon } from "../../../src/sessions/background/types";
import { HostPlatform } from "../../../src/shared/HostPlatform";

const common: BackgroundCommon = {
  findProcess: () => Promise.resolve(undefined),
  stillLive: () => Promise.resolve(false),
  sleep: () => Promise.resolve(),
  run: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
};

const identity = { home: "/home/x", path: "/usr/bin" };

describe("LinuxBackground", () => {
  test("forHost gives an instance on a host with /proc only", () => {
    expect(LinuxBackground.forHost(HostPlatform.of("linux"))).toBeInstanceOf(LinuxBackground);
    expect(LinuxBackground.forHost(HostPlatform.of("darwin"))).toBeUndefined();
    expect(LinuxBackground.forHost(HostPlatform.of("win32"))).toBeUndefined();
  });

  test("pieces is undefined for a target with no identity", () => {
    const instances = { ensureDaemon: () => Promise.resolve({ ok: true as const }) } as unknown as Instances;
    expect(
      new LinuxBackground().pieces({ home: "/home/x", claudeBin: "/usr/bin/claude" }, instances, common),
    ).toBeUndefined();
  });

  test("pieces is undefined for instances with no daemon step", () => {
    const target = { home: "/home/x", claudeBin: "/usr/bin/claude", identity };
    expect(new LinuxBackground().pieces(target, {} as Instances, common)).toBeUndefined();
  });

  test("the pieces keep the daemon step of the instance user and fail on an own daemon", async () => {
    const users: (string | undefined)[] = [];

    const instances = {
      ensureDaemon: (user?: string) => {
        users.push(user);
        return Promise.resolve({ ok: true as const });
      },
    } as unknown as Instances;

    const target = { home: "/home/x", user: "bob", claudeBin: "/usr/bin/claude", identity };
    const pieces = new LinuxBackground().pieces(target, instances, common);
    expect(pieces?.ownDaemonFails).toBe(true);
    expect(await pieces?.ensureDaemon?.()).toEqual({ ok: true });
    expect(users).toEqual(["bob"]);
  });
});
