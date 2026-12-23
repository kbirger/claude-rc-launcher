// Fake parts of the machine for a driver in a test. None of them runs a command, starts a process or writes a file.
import type { LinuxMachine } from "../src/platform/linux";
import type { UpdateEnv } from "../src/platform/linux/update";
import type { ProcessReader } from "../src/sessions";
import { HostPlatform } from "../src/shared/HostPlatform";
import type { Runner, RunResult } from "../src/shared/runner";
import type { UserDirectory } from "../src/shared/users";
import type { SshRunner } from "../src/ssh";
import { fakeLinuxSsh } from "./fakessh";
import { allTrusted } from "./platform/linux/alltrusted";

/** A test reads no processes of the host. */
export const noProcesses: ProcessReader = { read: () => Promise.resolve(new Map()) };

/** The answer of a command in a test: as if the program were missing. */
const NOT_RUN: RunResult = { code: 127, stdout: "", stderr: "a test runs no command" };

/** A runner that runs nothing and answers as if the program were missing. */
export const noCommands: Runner = () => Promise.resolve(NOT_RUN);

/** A maintenance runner that starts no `ssh`. */
export const noMaintenanceSsh: SshRunner = () => Promise.resolve(NOT_RUN);

/** A user directory with no users. */
export const noUsers: UserDirectory = {
  list: () => Promise.resolve([]),
  get: () => Promise.resolve(undefined),
  lookup: () => Promise.resolve(undefined),
};

/** An update environment of a machine that is not the installed service, so that the updater refuses each update. */
export function refusingUpdateEnv(): UpdateEnv {
  return {
    fetch: Object.assign(() => Promise.reject(new Error("a test has no network")), { preconnect: () => {} }),
    run: () => NOT_RUN,
    runAsync: () => Promise.resolve(NOT_RUN),
    writeTemp: () => {
      throw new Error("a test writes no update file");
    },
    removeTemp: () => {},
    platform: "test",
    arch: "test",
    execPath: "/nonexistent/claude-rc-launcher",
    version: "0.0.0-test",
    layout: { scope: "user", bin: "/nonexistent/.local/bin/claude-rc-launcher", unitPath: "/nonexistent/unit" },
    exists: () => false,
    readFile: () => {
      throw new Error("a test reads no update file");
    },
    realpath: (path) => path,
    pathEnv: "",
    homes: [],
    startWatchdog: () => {
      throw new Error("a test starts no watchdog");
    },
  };
}

/**
 * The parts of a Linux machine for `linuxDriver` in a test: no command, no user, every folder trusted, not root, an
 * update environment that refuses, the fake SSH wiring and no processes. The test can give any part.
 */
export function testLinuxMachine(overrides: Partial<LinuxMachine> = {}): LinuxMachine {
  return {
    host: HostPlatform.of("linux"),
    run: noCommands,
    isRoot: () => false,
    sshDir: "/run/claude-rc-ssh",
    users: noUsers,
    trust: allTrusted,
    updateEnv: refusingUpdateEnv(),
    ssh: fakeLinuxSsh,
    processReader: () => noProcesses,
    maintenanceSsh: noMaintenanceSsh,
    ...overrides,
  };
}
