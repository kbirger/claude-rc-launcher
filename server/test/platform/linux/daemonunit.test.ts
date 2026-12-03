import { describe, expect, test } from "bun:test";
import { daemonUnitName, parseDaemonOrigin, renderDaemonUnit } from "../../../src/platform/linux/daemonunit";
import { envLine } from "../../../src/platform/linux/unit";

const unit = (over: Partial<Parameters<typeof renderDaemonUnit>[0]> = {}) =>
  renderDaemonUnit({
    scope: "system",
    user: "u",
    home: "/home/u",
    path: "/usr/bin:/bin",
    claudeBin: "/home/u/.local/bin/claude",
    ...over,
  });

describe("daemon unit", () => {
  test("daemonUnitName", () => {
    expect(daemonUnitName("u")).toBe("claude-rc-daemon-u.service");
  });

  test("parseDaemonOrigin reads the origin", () => {
    expect(parseDaemonOrigin("pid:     625316\norigin:  foreground\n")).toBe("foreground");
    expect(parseDaemonOrigin("pid:     1\norigin:  transient — started on-demand by claude --bg\n")).toBe("transient");
    expect(parseDaemonOrigin("pid:     1\norigin:  systemd\n")).toBe("other");
    expect(parseDaemonOrigin("not running")).toBeUndefined();
  });

  test("renderDaemonUnit has the kill mode", () => {
    const lines = unit().split("\n");

    for (const line of [
      "User=u",
      "ExecStart=/home/u/.local/bin/claude daemon run",
      "KillMode=process",
      "Restart=always",
      "RestartSec=5",
      "WantedBy=multi-user.target",
      "Type=simple",
      "[Unit]",
      "[Service]",
    ]) {
      expect(lines).toContain(line);
    }
  });

  test("renderDaemonUnit stops a left-over daemon before the start and keeps its sessions", () => {
    const lines = unit().split("\n");
    const stop = "ExecStartPre=-/home/u/.local/bin/claude daemon stop --any --keep-workers";
    expect(lines).toContain(stop);
    expect(lines.indexOf(stop)).toBeLessThan(lines.indexOf("ExecStart=/home/u/.local/bin/claude daemon run"));
  });

  test("renderDaemonUnit quotes the program of the stop command", () => {
    const lines = unit({ claudeBin: "/home/my user/claude" }).split("\n");
    expect(lines).toContain('ExecStartPre=-"/home/my user/claude" daemon stop --any --keep-workers');
    expect(lines).toContain('ExecStart="/home/my user/claude" daemon run');
  });

  test("renderDaemonUnit for user scope", () => {
    const lines = unit({ scope: "user" }).split("\n");
    expect(lines.some((line) => line.startsWith("User="))).toBe(false);
    expect(lines).toContain("WantedBy=default.target");
  });

  test("renderDaemonUnit quotes the environment", () => {
    const lines = unit({ home: "/home/my user" }).split("\n");
    expect(lines).toContain(envLine("HOME", "/home/my user"));
  });
});
