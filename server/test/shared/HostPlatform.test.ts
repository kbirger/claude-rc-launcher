import { afterEach, beforeEach, expect, test } from "bun:test";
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
