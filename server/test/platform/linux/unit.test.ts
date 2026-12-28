import { describe, expect, test } from "bun:test";
import { parseConfig } from "../../../src/config/parse";
import { instanceId } from "../../../src/instances/naming";
import { LINUX_CONFIG_DEFAULTS } from "../../../src/platform/linux/config";
import {
  isNodeAccount,
  parseManaged,
  execWords,
  parseUnitSettings,
  parseUnitUser,
  renderUnit,
  runAsFor,
  sshRunDir,
  unitAgentLine,
  unitName,
} from "../../../src/platform/linux/unit";
import { defined } from "../../support";

const KEYS: Record<string, string> = {
  CLAUDE_BIN: "claude_bin",
  NAME_PREFIX: "name_prefix",
  SERVICE_HOME: "service_home",
  SERVICE_PATH: "service_path",
  SERVICE_USER: "service_user",
  SSH_AUTH_SOCK: "ssh_auth_sock",
  SYSTEMD_SCOPE: "scope",
};

const cfg = (extra: Record<string, string> = {}) => {
  const instance: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extra))
    instance[KEYS[key] ?? (key === "CLAUDE_RC_ARGS" ? "claude_rc_args" : key)] =
      key === "CLAUDE_RC_ARGS" ? value.split(/\s+/).filter(Boolean) : value;
  return parseConfig(
    {
      public_url: "https://x",
      instance,
      user_auth: {
        mode: "oidc",
        session_secret_file: "s",
        oidc: { issuer: "https://i", client_id: "c", client_secret_file: "c" },
      },
    },
    { readFile: () => "x".repeat(32) },
    { defaults: LINUX_CONFIG_DEFAULTS },
  );
};

const withSock = () => cfg({ SSH_AUTH_SOCK: "/run/ssh-agent.sock" });
const item = "/srv/claude/projects/monitoring";
const BS = String.fromCharCode(92);

describe("sshRequests in a unit", () => {
  const on = { createSession: true, spawnMode: "same-dir" as const, sshRequests: true, sudoRequests: false };
  const off = { ...on, sshRequests: false, sudoRequests: false };
  const line = `Environment="CLAUDE_RC_SSH_CONTROL=/run/claude-rc-ssh/${instanceId(item)}/control.sock"`;

  test("renderUnit adds the CLAUDE_RC_SSH_CONTROL line only when sshRequests is true", () => {
    expect(renderUnit(cfg(), item, "n", { settings: on }).split("\n")).toContain(line);
    expect(renderUnit(cfg(), item, "n", { settings: off })).not.toContain("CLAUDE_RC_SSH_CONTROL");
    expect(renderUnit(cfg(), item, "n")).not.toContain("CLAUDE_RC_SSH_CONTROL");
  });
  test("the line names the folder that the node gives", () => {
    const unit = renderUnit(cfg(), item, "n", { settings: on, sshDir: "/run/user/1000/claude-rc-ssh" });
    expect(unit).toContain(`CLAUDE_RC_SSH_CONTROL=/run/user/1000/claude-rc-ssh/${instanceId(item)}/control.sock`);
    expect(parseUnitSettings(unit)).toEqual(on);
  });
  test("parseUnitSettings reads sshRequests from that line", () => {
    expect(parseUnitSettings(renderUnit(cfg(), item, "n", { settings: on }))).toEqual(on);
    expect(parseUnitSettings(renderUnit(cfg(), item, "n", { settings: off }))).toEqual(off);
  });
  test("a unit from before this change parses as false", () => {
    const old = [
      `# managed-by: claude-rc-launcher path=${item}`,
      "[Service]",
      'Environment="HOME=/root"',
      "ExecStart=/bin/claude remote-control --name n --spawn same-dir",
      "",
    ].join("\n");
    expect(parseUnitSettings(old).sshRequests).toBe(false);
  });
});

describe("sudoRequests in a unit", () => {
  const base = { createSession: true, spawnMode: "same-dir" as const };
  const sudoOnly = { ...base, sshRequests: false, sudoRequests: true };
  const both = { ...base, sshRequests: true, sudoRequests: true };
  const line = `Environment="CLAUDE_RC_SSH_CONTROL=/run/claude-rc-ssh/${instanceId(item)}/control.sock"`;

  test("a unit with only sudoRequests has the control line", () => {
    expect(renderUnit(cfg(), item, "n", { settings: sudoOnly }).split("\n")).toContain(line);
  });
  test("the settings of the unit round-trip, sudo only and both", () => {
    expect(parseUnitSettings(renderUnit(cfg(), item, "n", { settings: sudoOnly }))).toEqual(sudoOnly);
    expect(parseUnitSettings(renderUnit(cfg(), item, "n", { settings: both }))).toEqual(both);
  });
  test("a unit with the control line and no allow line (from before sudo) reads as SSH only", () => {
    const old = [
      `# managed-by: claude-rc-launcher path=${item}`,
      "[Service]",
      line,
      "ExecStart=/bin/claude remote-control --name n --spawn same-dir",
      "",
    ].join("\n");
    expect(parseUnitSettings(old)).toMatchObject({ sshRequests: true, sudoRequests: false });
  });
});

describe("renderUnit", () => {
  test("matches proven template", () => {
    const out = renderUnit(withSock(), item, "myhost-monitoring");
    const expected = [
      `# managed-by: claude-rc-launcher path=${item}`,
      "[Unit]",
      "Description=Claude Code Remote Control Server",
      "After=network-online.target",
      "Wants=network-online.target",
      "",
      "[Service]",
      "Type=simple",
      "User=root",
      `WorkingDirectory=${item}`,
      `Environment="HOME=/root"`,
      `Environment="PATH=/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"`,
      `Environment="SSH_AUTH_SOCK=/run/ssh-agent.sock"`,
      "ExecStart=/root/.local/bin/claude remote-control --name myhost-monitoring --spawn same-dir",
      "StandardOutput=null",
      "StandardError=journal",
      "Restart=always",
      "RestartSec=10",
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ];
    expect(out.split("\n")).toEqual(expected);
  });

  test("no SSH_AUTH_SOCK without config", () => {
    expect(renderUnit(cfg(), item, "n")).not.toContain("SSH_AUTH_SOCK");
  });

  test("User comes from config", () => {
    expect(renderUnit(cfg({ SERVICE_USER: "bob" }), item, "n")).toContain("\nUser=bob\n");
  });

  test("marker round-trips; non-marker is null", () => {
    expect(parseManaged(renderUnit(cfg(), item, "n"))).toEqual({ path: item });
    expect(parseManaged("[Unit]\nDescription=x\n")).toBeNull();
    expect(parseManaged("")).toBeNull();
  });

  test("hostile path is escaped", () => {
    const entry = '/srv/my "proj" 100%$x é';
    const out = renderUnit(cfg(), entry, "n");
    expect(out).toContain('WorkingDirectory=/srv/my "proj" 100%%$x é\n');
    expect(out.split("\n").filter((part) => part.startsWith("ExecStart="))).toEqual([
      "ExecStart=/root/.local/bin/claude remote-control --name n --spawn same-dir",
    ]);
    expect(parseManaged(out)).toEqual({ path: entry });
  });

  test("control chars throw", () => {
    expect(() => renderUnit(cfg(), "/a\nb", "n")).toThrow();
    expect(() => renderUnit(cfg(), "/a\u0001b", "n")).toThrow();
    expect(() => renderUnit(cfg(), "/a\rb", "n")).toThrow();
    expect(() => renderUnit(cfg(), "/a\u007fb", "n")).toThrow();
  });

  test("backslash and edge whitespace in path throw", () => {
    expect(() => renderUnit(cfg(), "/srv/x" + BS, "n")).toThrow();
    expect(() => renderUnit(cfg(), "/srv/a" + BS + "b/c", "n")).toThrow();
    expect(() => renderUnit(cfg(), "/srv/x ", "n")).toThrow();
    expect(() => renderUnit(cfg(), "/srv/x\t", "n")).toThrow();
  });

  test("control chars in claudeRcArgs and sshAuthSock throw", () => {
    expect(() => renderUnit(cfg({ CLAUDE_RC_ARGS: "--a --b\u0001c" }), item, "n")).toThrow();
    expect(() => renderUnit(cfg({ CLAUDE_BIN: "cl\naude" }), item, "n")).toThrow();
    expect(() => renderUnit(cfg({ SSH_AUTH_SOCK: "/run/a\nExecStartPre=x" }), item, "n")).toThrow();
    expect(() => renderUnit(cfg({ SERVICE_USER: "bob" + BS }), item, "n")).toThrow();
  });

  test("relative path throws", () => {
    expect(() => renderUnit(cfg(), "rel/dir", "n")).toThrow();
  });

  test("invalid name throws", () => {
    expect(() => renderUnit(cfg(), item, "a b")).toThrow();
    expect(() => renderUnit(cfg(), item, "")).toThrow();
  });

  test("claudeBin with space is double-quoted; specials escaped", () => {
    const out = renderUnit(cfg({ CLAUDE_BIN: "/opt/my claude/bin/claude" }), item, "n");
    expect(out).toContain('ExecStart="/opt/my claude/bin/claude" remote-control --name n');
    const out2 = renderUnit(cfg({ CLAUDE_BIN: String.raw`/o/a"b$c%d\e` }), item, "n");
    expect(out2).toContain(String.raw`ExecStart="/o/a\"b$$c%%d\\e" remote-control`);
  });

  test("Environment values escape quotes, backslashes and %", () => {
    const out = renderUnit(cfg({ SERVICE_HOME: String.raw`/h/a"b%c\d` }), item, "n");
    expect(out).toContain(String.raw`Environment="HOME=/h/a\"b%%c\\d"`);
  });

  test("control chars in config values throw", () => {
    expect(() => renderUnit(cfg({ SERVICE_PATH: "/a\nExecStartPre=x" }), item, "n")).toThrow();
    expect(() => renderUnit(cfg({ SERVICE_USER: "root\nUser=x" }), item, "n")).toThrow();
  });
});

describe("unit names", () => {
  test("unitName", () => {
    expect(unitName("abc")).toBe("claude-rc-abc.service");
  });
});

describe("flag injection and scope", () => {
  test("renderUnit rejects a name starting with '-'", () => {
    expect(() => renderUnit(cfg(), item, "--dangerously-skip-permissions")).toThrow();
    expect(() => renderUnit(cfg(), item, "-x")).toThrow();
  });

  test("system scope has User= and multi-user.target", () => {
    const out = renderUnit(cfg(), item, "n");
    expect(out).toContain("\nUser=root\n");
    expect(out).toContain("WantedBy=multi-user.target");
  });

  test("user scope: WantedBy=default.target and no User=", () => {
    const out = renderUnit(cfg({ SYSTEMD_SCOPE: "user", SERVICE_USER: "bob" }), item, "n");
    expect(out).toContain("WantedBy=default.target");
    expect(out).not.toContain("multi-user.target");
    expect(out.split("\n").some((part) => part.startsWith("User="))).toBe(false);
  });
});

describe("renderUnit run-as user", () => {
  const alice = { name: "alice", uid: 1000, gid: 1000, home: "/home/alice" };
  test("uses the user, HOME, PATH and claude binary of runAs", () => {
    const out = renderUnit(cfg(), item, "n", { runAs: runAsFor(cfg(), alice) });
    expect(out).toContain("\nUser=alice\n");
    expect(out).toContain('Environment="HOME=/home/alice"');
    expect(out).toContain(
      'Environment="PATH=/home/alice/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"',
    );
    expect(out).toContain("\nExecStart=/home/alice/.local/bin/claude remote-control");
  });
  test("rejects a user name with a space, newline or equals sign", () => {
    for (const bad of ["a b", "a\nb", "a=b"]) {
      const ra = { user: bad, home: "/home/x", path: "/bin", claudeBin: "/home/x/.local/bin/claude" };
      expect(() => renderUnit(cfg(), item, "n", { runAs: ra })).toThrow();
      expect(() => runAsFor(cfg(), { ...alice, name: bad })).toThrow();
    }
  });
  test("omits User= in user scope for any runAs", () => {
    const out = renderUnit(cfg({ SYSTEMD_SCOPE: "user" }), item, "n", { runAs: runAsFor(cfg(), alice) });
    expect(out).not.toContain("User=");
  });
});

describe("parseUnitUser", () => {
  test("returns the name, or null when there is no User= line", () => {
    expect(parseUnitUser("[Service]\nUser=alice\nType=simple\n")).toBe("alice");
    expect(parseUnitUser("[Service]\nType=simple\n")).toBeNull();
  });
});

describe("unit settings", () => {
  test("round trip keeps settings with spaces and a percent sign in the binary path", () => {
    const config = cfg({ CLAUDE_RC_ARGS: "--verbose" });
    config.claudeBin = "/opt/my bin/100%/claude";
    const out = renderUnit(config, item, "my-proj", {
      settings: { createSession: false, spawnMode: "worktree", sshRequests: false, sudoRequests: false },
    });
    expect(out).toContain(
      '"/opt/my bin/100%%/claude" remote-control --name my-proj --verbose --spawn worktree --no-create-session-in-dir',
    );
    expect(parseUnitSettings(out)).toEqual({
      createSession: false,
      spawnMode: "worktree",
      sshRequests: false,
      sudoRequests: false,
    });
  });
  test("operator args with quotes and backslashes survive", () => {
    const config = cfg();
    config.claudeRcArgs = ["--note", 'a "b" c\\d $x', "--spawn", "worktree"];
    const out = renderUnit(config, item, "n", {
      settings: { createSession: false, spawnMode: "worktree", sshRequests: false, sudoRequests: false },
    });
    expect(parseUnitSettings(out)).toEqual({
      createSession: false,
      spawnMode: "worktree",
      sshRequests: false,
      sudoRequests: false,
    });
    expect(out).toContain('--note "a \\"b\\" c\\\\d $$x" --spawn worktree');
  });
  test("execWords undoes the execWord quoting", () => {
    const config = cfg();
    config.claudeBin = "/opt/my bin/100%/claude";
    config.claudeRcArgs = ["", "--note", 'a "b" c\\d $x %h', "$$", "%%", "plain", "--spawn", "worktree"];
    const out = renderUnit(config, item, "n");
    const value = defined(/^ExecStart=(.*)$/m.exec(out))[1];
    expect(execWords(value)).toEqual([config.claudeBin, "remote-control", "--name", "n", ...config.claudeRcArgs]);
  });
  test("old unit with flags reads back", () => {
    const entry = "ExecStart=/bin/claude remote-control --name x --spawn same-dir --no-create-session-in-dir\n";
    expect(parseUnitSettings(entry)).toEqual({
      createSession: false,
      spawnMode: "same-dir",
      sshRequests: false,
      sudoRequests: false,
    });
  });
  test("a unit with no flags reads as the defaults", () => {
    expect(parseUnitSettings("ExecStart=/bin/claude remote-control --name x\n")).toEqual({
      createSession: true,
      spawnMode: "same-dir",
      sshRequests: false,
      sudoRequests: false,
    });
    expect(parseUnitSettings("")).toEqual({
      createSession: true,
      spawnMode: "same-dir",
      sshRequests: false,
      sudoRequests: false,
    });
  });
  test("settings keep other operator flags", () => {
    const config = cfg();
    config.claudeRcArgs = ["--spawn", "worktree", "--permission-mode", "plan"];
    const out = renderUnit(config, item, "n", {
      settings: { createSession: true, spawnMode: "same-dir", sshRequests: false, sudoRequests: false },
    });
    expect(out).toContain("--name n --permission-mode plan --spawn same-dir\n");
  });
  test("without settings the args are untouched", () => {
    const config = cfg();
    config.claudeRcArgs = ["--no-create-session-in-dir", "--x"];
    expect(renderUnit(config, item, "n")).toContain("--name n --no-create-session-in-dir --x\n");
  });
});

describe("execWords edge cases", () => {
  test("words split on spaces and tabs, and runs of blanks make no empty word", () => {
    expect(execWords("a  b\tc")).toEqual(["a", "b", "c"]);
    expect(execWords("  a  ")).toEqual(["a"]);
    expect(execWords("")).toEqual([]);
  });

  test("a quoted blank is part of the word, and an empty quoted word is a word", () => {
    expect(execWords('"a b" c')).toEqual(["a b", "c"]);
    expect(execWords('"" x')).toEqual(["", "x"]);
    expect(execWords('a"b c"d')).toEqual(["ab cd"]);
  });

  test("a backslash keeps the next character, and a backslash at the end stays", () => {
    expect(execWords("a\\ b")).toEqual(["a b"]);
    expect(execWords('a\\"b')).toEqual(['a"b']);
    expect(execWords("a\\\\b")).toEqual(["a\\b"]);
    expect(execWords("ab\\")).toEqual(["ab\\"]);
  });

  test("a doubled percent or dollar is one character, and a single one stays", () => {
    expect(execWords("%%a $$b")).toEqual(["%a", "$b"]);
    expect(execWords("%a $b %%%")).toEqual(["%a", "$b", "%%"]);
  });
});

describe("renderUnit checks, in order", () => {
  const alice = { name: "alice", uid: 1000, gid: 1000, home: "/home/alice" };
  const withUser = (user: string) => ({ runAs: { ...runAsFor(cfg(), alice), user } });
  const defaultSettings = {
    createSession: true,
    spawnMode: "same-dir" as const,
    sshRequests: false,
    sudoRequests: false,
  };

  test("the name is checked before the path, and the path before the user", () => {
    expect(() => renderUnit(cfg(), "relative", "bad name")).toThrow("invalid instance name");
    expect(() => renderUnit(cfg(), "relative", "n")).toThrow("path must be absolute");
    expect(() => renderUnit(cfg(), item, "n", withUser("a b"))).toThrow("invalid service user");
    expect(() => renderUnit(cfg(), "relative", "n", withUser("a b"))).toThrow("path must be absolute");
  });

  test("each path error has its own message", () => {
    expect(() => renderUnit(cfg(), "/a\nb", "n")).toThrow("path contains control characters");
    expect(() => renderUnit(cfg(), "/a\\b", "n")).toThrow("path must not contain backslashes");
    expect(() => renderUnit(cfg(), "/a ", "n")).toThrow("path must not have leading or trailing whitespace");
  });

  test("a user with a control character, a backslash or an equals sign is refused with its own message", () => {
    expect(() => renderUnit(cfg(), item, "n", withUser("a\nb"))).toThrow("User contains control characters");
    expect(() => renderUnit(cfg(), item, "n", withUser("a\\b"))).toThrow("invalid service user");
    expect(() => renderUnit(cfg(), item, "n", withUser("a=b"))).toThrow("invalid service user");
  });

  test("the environment lines come in the order HOME, PATH, SSH_AUTH_SOCK, control and allow", () => {
    const out = renderUnit(withSock(), item, "n", { settings: { ...defaultSettings, sshRequests: true } });
    const keys = out
      .split("\n")
      .filter((line) => line.startsWith("Environment="))
      .map((line) => /^Environment="([A-Z_]+)=/.exec(line)?.[1]);
    expect(keys).toEqual(["HOME", "PATH", "SSH_AUTH_SOCK", "CLAUDE_RC_SSH_CONTROL", "CLAUDE_RC_CONTROL_ALLOW"]);
  });
});

describe("sshRunDir", () => {
  const system = { scope: "system" as const };
  const user = { scope: "user" as const };

  test("a system-scope node uses /run/claude-rc-ssh, whatever the process", () => {
    expect(sshRunDir(system, { env: { XDG_RUNTIME_DIR: "/run/user/1000" }, uid: 1000 })).toBe("/run/claude-rc-ssh");
  });
  test("a user-scope node uses XDG_RUNTIME_DIR", () => {
    expect(sshRunDir(user, { env: { XDG_RUNTIME_DIR: "/run/user/1000/" }, uid: 1000 })).toBe(
      "/run/user/1000/claude-rc-ssh",
    );
  });
  test("without XDG_RUNTIME_DIR, or with a relative one, it uses /run/user/<uid>", () => {
    expect(sshRunDir(user, { env: {}, uid: 1001 })).toBe("/run/user/1001/claude-rc-ssh");
    expect(sshRunDir(user, { env: { XDG_RUNTIME_DIR: "run" }, uid: 1001 })).toBe("/run/user/1001/claude-rc-ssh");
  });
  test("with neither, it throws", () => {
    expect(() => sshRunDir(user, { env: {}, uid: undefined })).toThrow("XDG_RUNTIME_DIR");
  });
});

describe("the agent line of a unit", () => {
  const settings = { createSession: true, spawnMode: "same-dir" as const, sshRequests: true, sudoRequests: false };
  const line = `Environment="CLAUDE_RC_SSH_AGENT=/run/claude-rc-ssh/${instanceId(item)}/agent.sock"`;
  const unitWith = (options: Parameters<typeof renderUnit>[3]) => renderUnit(cfg(), item, "n", options);

  test("it comes after the control lines, with SSH requests on and the account of the node", () => {
    const lines = unitWith({ settings, sameAccount: true }).split("\n");
    const at = lines.indexOf(line);
    expect(lines[at - 1]).toStartWith('Environment="CLAUDE_RC_CONTROL_ALLOW=');
    expect(lines[at + 1]).toStartWith("ExecStart=");
  });

  test("it names the folder that the node gives", () => {
    const unit = unitWith({ settings, sameAccount: true, sshDir: "/run/user/1000/claude-rc-ssh" });
    expect(unitAgentLine(unit)).toBe(
      `Environment="CLAUDE_RC_SSH_AGENT=/run/user/1000/claude-rc-ssh/${instanceId(item)}/agent.sock"`,
    );
  });

  test("another account, sudo requests only and no settings give no line", () => {
    const sudoOnly = { ...settings, sshRequests: false, sudoRequests: true };
    expect(unitAgentLine(unitWith({ settings }))).toBeUndefined();
    expect(unitAgentLine(unitWith({ settings, sameAccount: false }))).toBeUndefined();
    expect(unitAgentLine(unitWith({ settings: sudoOnly, sameAccount: true }))).toBeUndefined();
    expect(unitAgentLine(unitWith({ sameAccount: true }))).toBeUndefined();
  });

  test("a unit with the line gives the same settings", () => {
    expect(parseUnitSettings(unitWith({ settings, sameAccount: true }))).toEqual(settings);
  });
});

describe("isNodeAccount", () => {
  test("user scope has one account", () => {
    expect(isNodeAccount({ scope: "user" }, undefined, 1000)).toBe(true);
  });

  test("in system scope the ids decide, and an unknown account is never the one of the node", () => {
    expect(isNodeAccount({ scope: "system" }, 0, 0)).toBe(true);
    expect(isNodeAccount({ scope: "system" }, 999, 0)).toBe(false);
    expect(isNodeAccount({ scope: "system" }, undefined, undefined)).toBe(false);
  });
});
