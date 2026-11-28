import { describe, expect, test } from "bun:test";
import {
  daemonUnitName,
  hasJob,
  isServerSessionId,
  parseBackgrounded,
  parseDaemonOrigin,
  renderDaemonUnit,
  resumeArgs,
  shortId,
} from "../src/bgstart";
import { envLine } from "../src/unit";

const V5 = "2c82c1e2-c87f-5ad0-8721-058760173de5";
const V4 = "14fc543e-92c1-4df4-bd9d-676d81368707";

const unit = (over: Partial<Parameters<typeof renderDaemonUnit>[0]> = {}) =>
  renderDaemonUnit({
    scope: "system",
    user: "u",
    home: "/home/u",
    path: "/usr/bin:/bin",
    claudeBin: "/home/u/.local/bin/claude",
    ...over,
  });

describe("bgstart", () => {
  test("isServerSessionId tells v5 from v4", () => {
    expect(isServerSessionId(V5)).toBe(true);
    expect(isServerSessionId(V4)).toBe(false);
  });

  test("shortId and resumeArgs", () => {
    expect(shortId(V4)).toBe("14fc543e");
    expect(resumeArgs(V4)).toEqual(["--bg", "--remote-control", "--resume", V4]);
    expect(daemonUnitName("u")).toBe("claude-rc-daemon-u.service");
  });

  test("parseBackgrounded accepts the short id", () => {
    expect(parseBackgrounded("backgrounded · 14fc543e (idle — send a prompt to start)\n", V4, false)).toEqual({ ok: true });
  });

  test("parseBackgrounded refuses a copy", () => {
    const out = "started a copy as 8405a449\nbackgrounded · 8405a449\n";
    expect(parseBackgrounded(out, V4, false)).toEqual({
      ok: false,
      error: "Claude Code started a copy of the session instead of the session itself.",
    });
  });

  test("parseBackgrounded refuses its own daemon on Linux", () => {
    const out = "Starting background service…\nbackgrounded · 14fc543e";
    expect(parseBackgrounded(out, V4, true)).toEqual({
      ok: false,
      error: "The session started outside the daemon unit. A node restart stops it.",
    });
    expect(parseBackgrounded(out, V4, false)).toEqual({ ok: true });
  });

  test("parseBackgrounded refuses other output", () => {
    expect(parseBackgrounded("", V4, false)).toEqual({
      ok: false,
      error: "Claude Code did not start the session in the background.",
    });
  });

  test("hasJob finds the session", () => {
    const json = '[{"id":"14fc543e","sessionId":"14fc543e-92c1-4df4-bd9d-676d81368707","kind":"background"}]';
    expect(hasJob(json, V4)).toBe(true);
    expect(hasJob(json, V5)).toBe(false);
    expect(hasJob("not json", V4)).toBe(false);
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

  test("renderDaemonUnit for user scope", () => {
    const lines = unit({ scope: "user" }).split("\n");
    expect(lines.some((l) => l.startsWith("User="))).toBe(false);
    expect(lines).toContain("WantedBy=default.target");
  });

  test("renderDaemonUnit quotes the environment", () => {
    const lines = unit({ home: "/home/my user" }).split("\n");
    expect(lines).toContain(envLine("HOME", "/home/my user"));
  });
});
