import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostPlatform } from "../../src/shared/HostPlatform";
import { defined } from "../support";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hostplatform-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("linux has procfs and the fd lookup", () => {
  const host = HostPlatform.of("linux");
  expect([host.fileModes, host.procfs, host.paths.family]).toEqual([true, true, "posix"]);
  expect(host.fdPath).toBeDefined();
  expect(host.managedSettingsPath).toBe("/etc/claude-code/managed-settings.json");
  expect(host.sshHostKeyFile).toBe("/etc/ssh/ssh_host_ed25519_key.pub");
});

test("win32 has no file modes and no procfs", () => {
  const host = HostPlatform.of("win32");
  expect([host.fileModes, host.procfs, host.fdPath, host.managedSettingsPath]).toEqual([
    false,
    false,
    undefined,
    undefined,
  ]);
  expect(host.paths.family).toBe("win32");
  expect(host.sshHostKeyFile).toBe("C:\\ProgramData\\ssh\\ssh_host_ed25519_key.pub");
});

test("sudo requests work on linux and win32 nodes, not on darwin", () => {
  expect(HostPlatform.of("linux").sudoRequests).toBe(true);
  expect(HostPlatform.of("win32").sudoRequests).toBe(true);
  expect(HostPlatform.of("darwin").sudoRequests).toBe(false);
  expect(HostPlatform.of("win32").with({ procfs: false }).sudoRequests).toBe(true);
});

test("darwin keeps file modes and has no procfs", () => {
  const host = HostPlatform.of("darwin");
  expect([host.fileModes, host.procfs, host.fdPath, host.managedSettingsPath]).toEqual([
    true,
    false,
    undefined,
    undefined,
  ]);
  expect(host.sshHostKeyFile).toBe("/etc/ssh/ssh_host_ed25519_key.pub");
});

test("of caches one instance per name and current is this process", () => {
  expect(HostPlatform.of("linux")).toBe(HostPlatform.of("linux"));
  expect(HostPlatform.current().name).toBe(process.platform);
});

test("with replaces facts and keeps the rest", () => {
  const host = HostPlatform.of("linux").with({ fileModes: false });
  expect([host.fileModes, host.procfs, host.name]).toEqual([false, true, "linux"]);
});

test.skipIf(process.platform !== "linux")("fdPath names the file of an open descriptor", async () => {
  const file = join(dir, "a.txt");
  writeFileSync(file, "x");
  const { open } = await import("node:fs/promises");
  const handle = await open(file, "r");

  try {
    expect(await defined(HostPlatform.of("linux").fdPath)(handle.fd)).toBe(file);
  } finally {
    await handle.close();
  }
});

test("assertOwnerOnly refuses a 0644 file on linux and accepts it on win32", () => {
  const file = join(dir, "secret");
  writeFileSync(file, "x");
  chmodSync(file, 0o644);
  expect(() => {
    HostPlatform.of("linux").assertOwnerOnly(file);
  }).toThrow(`${file} must not be accessible by group or others (chmod 600)`);
  expect(() => {
    HostPlatform.of("win32").assertOwnerOnly(file);
  }).not.toThrow();
  chmodSync(file, 0o600);
  expect(() => {
    HostPlatform.of("linux").assertOwnerOnly(file);
  }).not.toThrow();
});

test("makePrivateDir makes a 0700 folder on linux", async () => {
  const target = join(dir, "a", "b");
  await HostPlatform.of("linux").makePrivateDir(target);
  expect(statSync(target).mode & 0o777).toBe(0o700);
});

test("makePrivateDir leaves an existing folder alone", async () => {
  const target = join(dir, "old");
  await HostPlatform.of("linux").makePrivateDir(target);
  chmodSync(target, 0o750);
  await HostPlatform.of("linux").makePrivateDir(target);
  expect(statSync(target).mode & 0o777).toBe(0o750);
});

test("chmod does nothing without file modes", async () => {
  const file = join(dir, "f");
  writeFileSync(file, "x");
  chmodSync(file, 0o644);
  await HostPlatform.of("win32").chmod(file, 0o600);
  expect(statSync(file).mode & 0o777).toBe(0o644);
  await HostPlatform.of("linux").chmod(file, 0o600);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

describe("assertRootOnlyFolder", () => {
  const stats = (table: Record<string, { uid: number; mode: number }>) => (value: string) => defined(table[value]);
  const same = (value: string) => value;
  const good = { uid: 0, mode: 0o755 };
  const host = HostPlatform.of("linux");

  test("passes when the folder and every folder above it belong to root and only root can write", () => {
    const lstat = stats({ "/": good, "/opt": good, "/opt/ak": good, "/opt/ak/claude-rc": good });
    expect(() => {
      host.assertRootOnlyFolder("/opt/ak/claude-rc", lstat, same);
    }).not.toThrow();
  });

  test("refuses a folder that group can write, and names it", () => {
    const lstat = stats({ "/": good, "/opt": good, "/opt/ak": good, "/opt/ak/claude-rc": { uid: 0, mode: 0o775 } });
    expect(() => {
      host.assertRootOnlyFolder("/opt/ak/claude-rc", lstat, same);
    }).toThrow("/opt/ak/claude-rc can be written by a user other than root (group can write)");
  });

  test("refuses a folder above it that another user owns, also with the sticky bit", () => {
    const lstat = stats({ "/": good, "/opt": { uid: 1000, mode: 0o755 }, "/opt/ak": good, "/opt/ak/claude-rc": good });
    expect(() => {
      host.assertRootOnlyFolder("/opt/ak/claude-rc", lstat, same);
    }).toThrow("/opt can be written by a user other than root (owner uid 1000)");
    const sticky = stats({ "/": { uid: 0, mode: 0o1777 }, "/tmp": { uid: 0, mode: 0o1777 } });
    expect(() => {
      host.assertRootOnlyFolder("/tmp", sticky, same);
    }).toThrow("/tmp can be written");
  });

  test("checks the real path, so a link into a writable folder fails", () => {
    const lstat = stats({ "/": good, "/home": { uid: 0, mode: 0o777 }, "/home/u": good });
    expect(() => {
      host.assertRootOnlyFolder("/link", lstat, () => "/home/u");
    }).toThrow("/home can be written");
  });
});
