import { describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { isHubOnly, parseConfig } from "../src/config/parse";
import { LINUX_CONFIG_DEFAULTS } from "../src/platform/linux/config";

const script = path.resolve(import.meta.dir, "../../deploy/install-binary.sh");
const mode = (item: string) => statSync(item).mode & 0o777;

function run(args: string[], env: Record<string, string>) {
  const syncSubprocess = Bun.spawnSync(["bash", script, ...args], {
    env: { ...process.env, SKIP_SYSTEMCTL: "1", ...env },
  });
  return { code: syncSubprocess.exitCode, out: syncSubprocess.stdout.toString() + syncSubprocess.stderr.toString() };
}

function setup() {
  const file = mkdtempSync(path.join(os.tmpdir(), "rc-inst-"));
  const bin = path.join(file, "src-bin");
  // The script only checks for the ELF magic bytes and copies the file. A stub keeps each test fast: the Bun executable is over 100 MB.
  writeFileSync(bin, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from("stub\n")]), { mode: 0o755 });
  const env = {
    PREFIX: path.join(file, "prefix"),
    SYSTEMD_DIR: path.join(file, "systemd"),
    CONFIG_DIR: path.join(file, "etc"),
  };
  // The stub must not run: the sshd drop-in tests run the installed binary for real.
  return { dir: file, bin, env };
}

describe.skipIf(process.platform === "win32")("install-binary.sh --service", () => {
  test("installs binary, unit with --config, config.toml and session.secret; blocks enabling", () => {
    const { bin, env } = setup();
    const outcome = run(["--service", bin], env);
    expect(outcome.code).toBe(0);
    const dest = path.join(env.PREFIX, "bin/claude-rc-launcher");
    expect(mode(dest)).toBe(0o755);
    const unit = readFileSync(path.join(env.SYSTEMD_DIR, "claude-rc-launcher.service"), "utf8");
    expect(unit).toContain(`ExecStart=${dest} --config ${env.CONFIG_DIR}/config.toml`);
    expect(unit).not.toContain("EnvironmentFile");
    expect(mode(path.join(env.CONFIG_DIR, "config.toml"))).toBe(0o644);
    expect(readFileSync(path.join(env.CONFIG_DIR, "config.toml"), "utf8")).toContain("example.com");
    const secret = path.join(env.CONFIG_DIR, "session.secret");
    expect(mode(secret)).toBe(0o600);
    expect(readFileSync(secret, "utf8").trim().length).toBeGreaterThanOrEqual(32);
    expect(outcome.out).toContain("Not enabling the service yet");
    expect(outcome.out).toContain("config.toml");
    expect(outcome.out).toContain("oidc-client.secret");
  });

  test("second run leaves config and secret byte-identical", () => {
    const { bin, env } = setup();
    run(["--service", bin], env);
    const files = ["config.toml", "session.secret"].map((item) => path.join(env.CONFIG_DIR, item));
    const before = files.map((file) => readFileSync(file, "utf8"));
    run(["--service", bin], env);
    expect(files.map((file) => readFileSync(file, "utf8"))).toEqual(before);
  });

  test("a filled-in config and client secret lets it proceed", () => {
    const { bin, env } = setup();
    run(["--service", bin], env);
    writeFileSync(path.join(env.CONFIG_DIR, "config.toml"), 'public_url = "https://rc.mine.org"\n');
    writeFileSync(path.join(env.CONFIG_DIR, "oidc-client.secret"), "abc\n");
    const outcome = run(["--service", bin], env);
    expect(outcome.out).not.toContain("Not enabling");
    expect(existsSync(path.join(env.CONFIG_DIR, "session.secret"))).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("install-binary.sh --service --trusted-network", () => {
  const configOf = (env: Record<string, string>) => readFileSync(path.join(env.CONFIG_DIR, "config.toml"), "utf8");

  test("writes a config without login that parses, makes no secret, and does not wait for one", () => {
    const { bin, env } = setup();
    const outcome = run(["--service", "--trusted-network", bin], { ...env, TAILSCALE_BIN: "/nonexistent" });
    expect(outcome.code).toBe(0);
    const text = configOf(env);
    expect(text).toContain('mode = "trusted-network"');
    expect(text).toContain('public_url = "http://localhost:8080"');
    expect(existsSync(path.join(env.CONFIG_DIR, "session.secret"))).toBe(false);
    expect(outcome.out).not.toContain("Not enabling");
    expect(outcome.out).toContain("No login");
    const config = parseConfig(Bun.TOML.parse(text), { readFile: () => "" }, { defaults: LINUX_CONFIG_DEFAULTS });
    expect(config.userAuth).toEqual({
      mode: "trusted-network",
      trustedPeers: ["127.0.0.0/8", "::1", "100.64.0.0/10", "fd7a:115c:a1e0::/48"],
    });
  });

  test("--public-url goes into the new config, and a second run keeps the file", () => {
    const { bin, env } = setup();
    run(["--service", "--trusted-network", "--public-url", "http://box.tail1.ts.net:8080", bin], env);
    expect(configOf(env)).toContain('public_url = "http://box.tail1.ts.net:8080"');
    const outcome = run(["--service", "--trusted-network", "--public-url", "http://other:8080", bin], env);
    expect(configOf(env)).toContain('public_url = "http://box.tail1.ts.net:8080"');
    expect(outcome.out).toContain("is not written into an existing");
  });

  test("the port of --public-url is the port of the hub", () => {
    const { bin, env } = setup();
    run(["--service", "--trusted-network", "--public-url", "http://localhost:18080", bin], env);
    expect(configOf(env)).toMatch(/^port = 18080$/m);
    const plain = setup();
    run(["--service", "--trusted-network", "--public-url", "http://localhost", plain.bin], plain.env);
    expect(configOf(plain.env)).toMatch(/^port = 8080$/m);
  });

  test("the Tailscale address of the machine is the default public_url", () => {
    const { dir, bin, env } = setup();
    const tailscale = path.join(dir, "tailscale");
    writeFileSync(tailscale, '#!/bin/sh\n[ "$1 $2" = "ip -4" ] && echo 100.101.102.103\n', { mode: 0o755 });
    run(["--service", "--trusted-network", bin], { ...env, TAILSCALE_BIN: tailscale });
    expect(configOf(env)).toContain('public_url = "http://100.101.102.103:8080"');
  });

  test("a bad --public-url, a node, authentik and sudo are usage errors", () => {
    const { bin, env } = setup();
    const cases: [string[], string][] = [
      [["--public-url", "http://x/path"], "--public-url must be http:// or https://"],
      [["--public-url", 'http://x"; rm'], "--public-url must be http:// or https://"],
      [["--node"], "--trusted-network works on a hub only"],
      [["--sudo"], "--sudo needs --authentik-url, which --trusted-network does not use"],
      [
        ["--authentik-url", "https://auth.example.com", "--public-url", "https://x"],
        "cannot be used with --authentik-url",
      ],
    ];

    for (const [extra, message] of cases) {
      const outcome = run(["--service", "--trusted-network", ...extra, bin], env);
      expect(outcome.code).toBe(2);
      expect(outcome.out).toContain(message);
    }

    expect(existsSync(path.join(env.CONFIG_DIR, "config.toml"))).toBe(false);
    expect(run(["--trusted-network", bin], env).out).toContain("--trusted-network requires --service");
  });

  test("--public-url without --authentik-url or --trusted-network is still an error", () => {
    const { bin, env } = setup();
    const outcome = run(["--service", "--public-url", "https://x", bin], env);
    expect(outcome.code).toBe(2);
    expect(outcome.out).toContain("--public-url needs --authentik-url or --trusted-network");
  });
});

describe.skipIf(process.platform === "win32")("install-binary.sh --service --node", () => {
  test("installs the node config, no session.secret; unit has StateDirectory; placeholders block enabling", () => {
    const { bin, env } = setup();
    const outcome = run(["--service", "--node", bin], env);
    expect(outcome.code).toBe(0);
    const conf = readFileSync(path.join(env.CONFIG_DIR, "config.toml"), "utf8");
    expect(conf).toContain('mode = "node"');
    expect(conf).toContain("[tls]");
    expect(existsSync(path.join(env.CONFIG_DIR, "session.secret"))).toBe(false);
    const unit = readFileSync(path.join(env.SYSTEMD_DIR, "claude-rc-launcher.service"), "utf8");
    expect(unit).toContain("StateDirectory=claude-rc-launcher");
    expect(outcome.out).toContain("Not enabling the service yet");
    expect(outcome.out).toContain("node-cert.pem");
    expect(outcome.out).toContain("fingerprint");
  });

  test("second run leaves the config byte-identical", () => {
    const { bin, env } = setup();
    run(["--service", "--node", bin], env);
    const file = path.join(env.CONFIG_DIR, "config.toml");
    const before = readFileSync(file, "utf8");
    run(["--service", "--node", bin], env);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("a filled-in config with a node_auth method lets it proceed; none does not", () => {
    const { bin, env } = setup();
    run(["--service", "--node", bin], env);
    const file = path.join(env.CONFIG_DIR, "config.toml");
    const head = ['mode = "node"', "[tls]", 'names = ["pi.internal"]'];
    writeFileSync(file, head.join("\n") + "\n");
    expect(run(["--service", "--node", bin], env).out).toContain("node_auth");
    writeFileSync(file, [...head, "[[node_auth.secret]]", `sha256 = "${"a".repeat(64)}"`].join("\n") + "\n");
    const outcome = run(["--service", "--node", bin], env);
    expect(outcome.out).not.toContain("Not enabling");
  });

  test("placeholders in comment lines do not block enabling", () => {
    const { bin, env } = setup();
    run(["--service", "--node", bin], env);
    const file = path.join(env.CONFIG_DIR, "config.toml");
    const lines = [
      "# Placeholder values (example.com, replace-with-...) must be replaced",
      'mode = "node"',
      "[tls]",
      'names = ["pi.internal"]',
      "[[node_auth.secret]]",
      `sha256 = "${"a".repeat(64)}"`,
      '  # public_key = "replace-with-the-hub-public-key"',
    ];
    writeFileSync(file, lines.join("\n") + "\n");
    expect(run(["--service", "--node", bin], env).out).not.toContain("Not enabling");
    writeFileSync(file, [...lines, 'host = "pi.example.com"'].join("\n") + "\n");
    expect(run(["--service", "--node", bin], env).out).toContain("Not enabling");
  });

  test("each line that still has a placeholder is listed with its number, and comments are not", () => {
    const { bin, env } = setup();
    run(["--service", "--node", bin], env);
    const lines = [
      "# public_key = replace-with-comment",
      'host = "10.0.0.9" # was old.example.com',
      '  names = ["a#b", "pi.example.com"]   # the names',
      "[[node_auth.hub_key]]",
      "public_key = 'replace-with-the-hub-public-key'",
    ];
    writeFileSync(path.join(env.CONFIG_DIR, "config.toml"), lines.join("\n") + "\n");
    const listed = run(["--service", "--node", bin], env)
      .out.split("\n")
      .filter((line) => /^ +line \d/.test(line));
    expect(listed).toEqual([
      '      line 3: names = ["a#b", "pi.example.com"]',
      "      line 5: public_key = 'replace-with-the-hub-public-key'",
    ]);
  });

  test("a placeholder only in a comment after a value does not block enabling", () => {
    const { bin, env } = setup();
    run(["--service", "--node", bin], env);
    const lines = [
      'mode = "node" # was old.example.com',
      "[[node_auth.secret]]",
      `sha256 = "${"a".repeat(64)}" # replace-with-x`,
    ];
    writeFileSync(path.join(env.CONFIG_DIR, "config.toml"), lines.join("\n") + "\n");
    expect(run(["--service", "--node", bin], env).out).not.toContain("Not enabling");
  });

  test("a node file with a hub_key row lets it proceed; only node_auth.oidc does not", () => {
    const { bin, env } = setup();
    run(["--service", "--node", bin], env);
    const file = path.join(env.CONFIG_DIR, "config.toml");
    const head = ['mode = "node"', "[tls]", 'names = ["pi.internal"]'];
    writeFileSync(file, [...head, "[node_auth.oidc]", 'issuer = "https://idp"'].join("\n") + "\n");
    expect(run(["--service", "--node", bin], env).out).toContain("node_auth");
    writeFileSync(
      file,
      [...head, "[[node_auth.hub_key]]", `public_key = "${Buffer.alloc(32, 1).toString("base64url")}"`].join("\n") +
        "\n",
    );
    const outcome = run(["--service", "--node", bin], env);
    expect(outcome.out).not.toContain("Not enabling");
  });
});

/**
 * The passwd line of the account `kirill` with the home `home`. Its ids are those of the test, so that chown works
 * without root. A test that runs as root gets ids that are not 0, because --user refuses root.
 */
function passwdLine(home: string): string {
  const own = process.getuid?.() ?? 0;
  const ids = own === 0 ? "4242:4242" : `${String(own)}:${String(process.getgid?.())}`;
  return `kirill:x:${ids}::${home}:/bin/bash`;
}

describe.skipIf(process.platform !== "linux")("install-binary.sh --service --node --user", () => {
  /** A home for the account, and its passwd line with the uid and gid of the test, so that chown works without root. */
  function account() {
    const { dir, bin, env } = setup();
    const home = path.join(dir, "home");
    mkdirSync(home);
    return { bin, home, env: { ...env, USER_PASSWD_LINE: passwdLine(home) } };
  }

  test("puts the binary, the user unit, the config and the state folder in the account's home", () => {
    const { bin, home, env } = account();
    const outcome = run(["--service", "--node", "--user", "kirill", bin], env);
    expect(outcome.code).toBe(0);
    const dest = path.join(home, ".local/bin/claude-rc-launcher");
    expect(mode(dest)).toBe(0o755);
    const conf = path.join(home, ".config/claude-rc-launcher/config.toml");
    const unit = readFileSync(path.join(home, ".config/systemd/user/claude-rc-launcher.service"), "utf8");
    expect(unit).toContain(`ExecStart=${dest} --config ${conf}`);
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).not.toContain("User=");
    expect(mode(conf)).toBe(0o600);
    const text = readFileSync(conf, "utf8");
    expect(text).toContain('scope = "user"');
    expect(text).toContain('service_user = "kirill"');
    expect(text).toContain(`service_home = "${home}"`);
    expect(text).toContain(`state_dir = "${home}/.local/state/claude-rc-launcher"`);
    expect(mode(path.join(home, ".local/state/claude-rc-launcher"))).toBe(0o700);
    expect(outcome.out).toContain("Would run: loginctl enable-linger kirill");
    expect(outcome.out).toContain("--service --node --user kirill");
    // Nothing goes to the system paths of the test.
    expect(existsSync(path.join(env.SYSTEMD_DIR, "claude-rc-launcher.service"))).toBe(false);
    expect(existsSync(path.join(env.PREFIX, "bin/claude-rc-launcher"))).toBe(false);
  });

  test("the config parses in user scope as the account", () => {
    const { bin, home, env } = account();
    run(["--service", "--node", "--user", "kirill", bin], env);
    const conf = readFileSync(path.join(home, ".config/claude-rc-launcher/config.toml"), "utf8");
    const filled = `${conf}\n[[node_auth.secret]]\nsha256 = "${"a".repeat(64)}"\n`;
    const cfg = parseConfig(Bun.TOML.parse(filled), { readFile: () => "" }, { defaults: LINUX_CONFIG_DEFAULTS });
    expect([cfg.scope, cfg.serviceUser, cfg.serviceHome]).toEqual(["user", "kirill", home]);
    expect(cfg.unitDir).toBe(path.join(home, ".config/systemd/user"));
  });

  test("refuses a hub, root, a bad name and a missing account", () => {
    const { bin, env } = account();
    expect(run(["--service", "--user", "kirill", bin], env)).toMatchObject({ code: 2 });
    const asRoot = { ...env, USER_PASSWD_LINE: "root:x:0:0::/root:/bin/sh" };
    expect(run(["--service", "--node", "--user", "kirill", bin], asRoot)).toMatchObject({ code: 2 });
    expect(run(["--service", "--node", "--user", "Bad;Name", bin], env)).toMatchObject({ code: 2 });
    expect(run(["--node", "--user", "kirill", bin], env).out).toContain("requires --service");
  });
});

describe.skipIf(process.platform !== "linux")("install-binary.sh --hub-only and --create-user", () => {
  /** A script on the path of the installer, in place of a program that reads or changes the accounts of the machine. */
  const command = (folder: string, name: string, body: string) => {
    writeFileSync(path.join(folder, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };

  /**
   * A machine where the account of the test does not exist until `useradd` runs, or exists from the start. `useradd`
   * makes the home and records its arguments. `groups` are the groups of the account.
   */
  function machine(options: { exists?: boolean; groups?: string; sudo?: string } = {}) {
    const { dir, bin, env } = setup();
    const home = path.join(dir, "home");
    const fakes = path.join(dir, "fakes");
    const made = path.join(dir, "useradd.args");
    mkdirSync(fakes);
    if (options.exists) mkdirSync(home);
    command(fakes, "getent", `[ -d "${home}" ] || exit 2; echo '${passwdLine(home)}'`);
    command(fakes, "useradd", `printf '%s\\n' "$@" > "${made}"; mkdir "${home}"`);
    command(fakes, "id", `echo "${options.groups ?? "claude-rc-hub"}"`);
    command(fakes, "sudo", `echo "${options.sudo ?? "not allowed"}"`);
    return {
      bin,
      home,
      conf: path.join(home, ".config/claude-rc-launcher/config.toml"),
      env: { ...env, PATH: `${fakes}:${process.env.PATH ?? ""}` },
      useradd: () => (existsSync(made) ? readFileSync(made, "utf8").trimEnd().split("\n") : undefined),
    };
  }

  const hubOnly = ["--service", "--hub-only"];

  /** A `/proc` with this script in the PID namespace 1, and one process with the user number `uid` in `namespace`. */
  function processes(dir: string, { uid, namespace }: { uid: number; namespace: number }): string {
    const proc = path.join(dir, "proc");

    for (const [folder, inside] of [
      ["self", 1],
      ["42", namespace],
    ] as const) {
      mkdirSync(path.join(proc, folder, "ns"), { recursive: true });
      symlinkSync(`pid:[${inside}]`, path.join(proc, folder, "ns/pid"));
    }

    const ids = Array.from({ length: 4 }, () => uid).join("\t");
    writeFileSync(path.join(proc, "42/status"), `Name:\tpostgres\nUid:\t${ids}\nGid:\t${ids}\n`);
    return proc;
  }

  test("makes claude-rc-hub, and puts a hub without sessions in its home", () => {
    const { bin, home, conf, env, useradd } = machine();
    const outcome = run([...hubOnly, bin], env);
    expect(outcome.code).toBe(0);
    const args = useradd() ?? [];
    expect(args.join(" ")).toStartWith(
      "--create-home --user-group --groups  --system --home-dir /var/lib/claude-rc-hub",
    );
    expect(args.join(" ")).toMatch(/--shell \S*nologin --uid \d+ claude-rc-hub$/);
    expect(mode(home)).toBe(0o700);
    expect(mode(conf)).toBe(0o600);
    expect(mode(path.join(path.dirname(conf), "session.secret"))).toBe(0o600);
    expect(mode(path.join(home, ".local/state/claude-rc-launcher"))).toBe(0o700);
    const unit = readFileSync(path.join(home, ".config/systemd/user/claude-rc-launcher.service"), "utf8");
    expect(unit).toContain(`ExecStart=${home}/.local/bin/claude-rc-launcher --config ${conf}`);
    expect(unit).toContain("NoNewPrivileges=yes");
    expect(outcome.out).toContain("Would run: loginctl enable-linger claude-rc-hub");
    expect(outcome.out).toContain("Skipped the sshd drop-in: a hub without sessions");
    expect(outcome.out).toContain("--service --hub-only --user claude-rc-hub");
    expect(outcome.out).toContain("oidc-client.secret (mode 600, owned by claude-rc-hub)");
  });

  test("the hub gets a user number that no process has, also no process of a container", () => {
    const { home, bin, env, useradd } = machine();
    const proc = processes(path.dirname(home), { uid: 899, namespace: 2 });
    expect(run([...hubOnly, bin], { ...env, PROC_DIR: proc }).code).toBe(0);
    const args = useradd() ?? [];
    expect(args[args.indexOf("--uid") + 1]).toBe("898");
  });

  test("a hub account that shares its user number with a container gets a warning", () => {
    const uid = Number(passwdLine("").split(":")[2]);
    const warning = `a process in a container has the user number of claude-rc-hub (${uid})`;

    for (const [namespace, warned] of [
      [2, true],
      [1, false],
    ] as const) {
      const { home, bin, env } = machine({ exists: true });
      const proc = processes(path.dirname(home), { uid, namespace });
      const { code, out } = run([...hubOnly, bin], { ...env, PROC_DIR: proc });
      expect(code).toBe(0);
      expect(out.includes(warning)).toBe(warned);
    }
  });

  test("the command to run again keeps --no-sshd and the binary", () => {
    const { bin, env } = machine();
    const { out } = run(["--service", "--node", "--no-sshd", "--create-user", "kirill", bin], env);
    expect(out).toContain(`--service --node --user kirill --no-sshd ${bin}`);
  });

  test.each([[[] as string[]], [["--trusted-network"]]])("the config with %p parses as a hub-only hub", (flags) => {
    const { bin, home, conf, env } = machine();
    expect(run([...hubOnly, ...flags, bin], { ...env, TAILSCALE_BIN: "/nonexistent" }).code).toBe(0);
    const defaults = { ...LINUX_CONFIG_DEFAULTS, processAccount: () => ({ name: "claude-rc-hub", home }) };
    const text = readFileSync(conf, "utf8");
    const cfg = parseConfig(Bun.TOML.parse(text), { readFile: () => "x".repeat(40) }, { defaults });
    expect(isHubOnly(cfg)).toBe(true);
    expect([cfg.scope, cfg.stateDir]).toEqual(["user", path.join(home, ".local/state/claude-rc-launcher")]);
  });

  test("a second run uses the account, and keeps the config and the secret", () => {
    const { bin, conf, env } = machine();
    run([...hubOnly, bin], env);
    const secret = path.join(path.dirname(conf), "session.secret");
    const before = [readFileSync(conf, "utf8"), readFileSync(secret, "utf8")];
    const again = run([...hubOnly, bin], env);
    expect(again.code).toBe(0);
    expect(again.out).not.toContain("Created the account");
    expect([readFileSync(conf, "utf8"), readFileSync(secret, "utf8")]).toEqual(before);
  });

  test("--create-user makes the account of a node with a login shell", () => {
    const { bin, conf, env, useradd } = machine();
    const outcome = run(["--service", "--node", "--create-user", "kirill", bin], env);
    expect(outcome.code).toBe(0);
    expect(useradd()).toEqual(["--create-home", "--user-group", "--groups", "", "--shell", "/bin/bash", "kirill"]);
    expect(readFileSync(conf, "utf8")).toContain('service_user = "kirill"');
    expect(outcome.out).toContain("--service --node --user kirill");
  });

  test("--create-user stops for an account that exists, and --user for one that does not", () => {
    const taken = machine({ exists: true });
    const refused = run([...hubOnly, "--create-user", "kirill", taken.bin], taken.env);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("the account kirill exists already. To use it, give --user kirill");
    expect(taken.useradd()).toBeUndefined();
    const free = machine();
    const missing = run([...hubOnly, "--user", "kirill", free.bin], free.env);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("there is no account kirill. To make it, use --create-user kirill");
  });

  test("a refused command makes no account", () => {
    const { bin, env, useradd } = machine();
    const cases: [string[], string][] = [
      [[...hubOnly, "--node", bin], "--hub-only and --node cannot be used together"],
      [[...hubOnly, "--user", "kirill", "--create-user", "kirill", bin], "not both"],
      [["--service", "--create-user", "kirill", bin], "--create-user works with --node or --hub-only"],
      [[...hubOnly, "--create-user", "Bad;Name", bin], "not a valid account name"],
      [[...hubOnly, "--interactive", bin], "cannot be used with --interactive"],
      [["--hub-only", bin], "--hub-only requires --service"],
      [[...hubOnly, "--admin-user", "alex", bin], "--admin-user needs --authentik-url"],
    ];

    for (const [args, text] of cases) {
      const outcome = run(args, env);
      expect(outcome.out).toContain(text);
      expect(outcome.code).toBe(2);
    }

    expect(run([...hubOnly, `${bin}-missing`], env).out).toContain("binary not found");
    expect(useradd()).toBeUndefined();
  });

  test("one account cannot have a hub and a node", () => {
    const { bin, env } = machine();
    expect(run(["--service", "--node", "--create-user", "kirill", bin], env).code).toBe(0);
    const hub = run([...hubOnly, "--user", "kirill", bin], env);
    expect(hub.code).toBe(1);
    expect(hub.out).toContain("belongs to a node. A hub and a node need two accounts");
    const other = machine();
    run([...hubOnly, other.bin], other.env);
    const node = run(["--service", "--node", "--user", "claude-rc-hub", other.bin], other.env);
    expect(node.code).toBe(1);
    expect(node.out).toContain("belongs to a hub");
  });

  test("an existing hub config that would run sessions as the account is refused", () => {
    const { bin, conf, env } = machine({ exists: true });
    mkdirSync(path.dirname(conf), { recursive: true });
    writeFileSync(conf, 'mode = "hub"\n');
    const outcome = run([...hubOnly, bin], env);
    expect(outcome.code).toBe(1);
    expect(outcome.out).toContain('has no local_node = "none"');
  });

  test("an existing account gets a warning for each way to root", () => {
    const risky = machine({ exists: true, groups: "kirill docker lxd", sudo: "(ALL) NOPASSWD: ALL" });
    const { out } = run(["--service", "--node", "--user", "kirill", risky.bin], risky.env);
    expect(out).toContain("kirill is in the group docker: through it, a session can become root");
    expect(out).toContain("kirill is in the group lxd");
    expect(out).toContain("sudo rules without a password (NOPASSWD)");
    const plain = machine({ exists: true });
    expect(run([...hubOnly, plain.bin], plain.env).out).not.toContain("become root");
  });
});

describe.skipIf(process.platform !== "linux")("install-binary.sh authentik and sudo flags", () => {
  const ISSUER = "https://auth.example.com/application/o/claude-rc-sudo/";
  const TOKEN = "tok-SECRET-1234";
  const FINGERPRINT = "ab12cd34";

  /** A real ELF (bash) as the installed binary. `bash authentik-setup ...` runs the recorder files of the work folder. */
  function fakeBinary() {
    const { dir, env } = setup();
    const bin = path.join(dir, "real-elf");
    copyFileSync("/bin/bash", bin);
    const work = path.join(dir, "work");
    const rec = path.join(dir, "rec");
    mkdirSync(work);
    mkdirSync(rec);
    writeFileSync(
      path.join(work, "authentik-setup"),
      [
        `printf '%s\\n' "$@" > "${rec}/authentik.args"`,
        `printf 'url=%s\\ntoken=%s\\n' "$AUTHENTIK_URL" "$AUTHENTIK_TOKEN" > "${rec}/authentik.env"`,
        `[ -z "$FAKE_SETUP_FAIL" ] || { echo "authentik said no" >&2; exit 1; }`,
        `echo "applied"`,
        `case " $* " in *" --sudo "*) [ -n "$FAKE_NO_SUDO_LINES" ] || printf 'sudo issuer: ${ISSUER}\\nsudo client id: cid-1\\nsudo key fingerprint: ${FINGERPRINT}'; [ -n "$FAKE_NO_NEWLINE" ] || [ -n "$FAKE_NO_SUDO_LINES" ] || echo ;; esac`,
        "",
      ].join("\n"),
    );
    writeFileSync(
      path.join(work, "elevate"),
      [
        `printf '%s\\n' "$@" > "${rec}/elevate.args"`,
        `printf '%s' "$AUTHENTIK_TOKEN" > "${rec}/elevate.token"`,
        `[ -z "$FAKE_ELEVATE_FAIL" ] || { echo "visudo refused" >&2; exit 1; }`,
        "",
      ].join("\n"),
    );
    const dest = path.join(env.PREFIX, "bin/claude-rc-launcher");

    const args = (name: string) => {
      const file = path.join(rec, name);
      return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n") : undefined;
    };

    return { dir, bin, env, work, rec, dest, args };
  }

  function runFake(
    fake: ReturnType<typeof fakeBinary>,
    flags: string[],
    extra: Record<string, string> = {},
    shell: string[] = ["bash"],
  ) {
    const outcome = Bun.spawnSync([...shell, script, ...flags, fake.bin], {
      cwd: fake.work,
      timeout: 30_000,
      env: { ...process.env, SKIP_SYSTEMCTL: "1", AUTHENTIK_TOKEN: "", ...fake.env, ...extra },
    });
    return { code: outcome.exitCode, out: outcome.stdout.toString() + outcome.stderr.toString() };
  }

  const hubFlags = [
    "--service",
    "--authentik-url",
    "https://auth.example.com",
    "--public-url",
    "https://rc.example.com",
  ];

  test("--authentik-url without AUTHENTIK_TOKEN stops before anything is installed", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, hubFlags);
    expect(outcome.code).toBe(1);
    expect(outcome.out).toContain("set AUTHENTIK_TOKEN in the environment");
    expect(existsSync(fake.dest)).toBe(false);
  });

  test("--authentik-url runs authentik-setup with --apply and --write-hub-config, and the token stays out of the arguments", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, [...hubFlags, "--admin-user", "alex"], { AUTHENTIK_TOKEN: TOKEN });
    expect(outcome.code).toBe(0);
    expect(fake.args("authentik.args")).toEqual([
      "--public-url",
      "https://rc.example.com",
      "--admin-user",
      "alex",
      "--apply",
      "--write-hub-config",
      fake.env.CONFIG_DIR,
    ]);
    expect(readFileSync(path.join(fake.rec, "authentik.env"), "utf8")).toBe(
      `url=https://auth.example.com\ntoken=${TOKEN}\n`,
    );
    expect(outcome.out).not.toContain(TOKEN);
    expect(fake.args("elevate.args")).toBeUndefined();
  });

  test("the token does not show in set -x output", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, hubFlags, { AUTHENTIK_TOKEN: TOKEN }, ["bash", "-x"]);
    expect(outcome.code).toBe(0);
    expect(fake.args("authentik.args")).toBeDefined();
    expect(outcome.out).not.toContain(TOKEN);
  });

  test("the token does not reach the other child commands", () => {
    const fake = fakeBinary();
    runFake(fake, [...hubFlags, "--sudo", "--sudo-user", "alice", "--admin-user", "alex"], { AUTHENTIK_TOKEN: TOKEN });
    expect(readFileSync(path.join(fake.rec, "elevate.args"), "utf8")).not.toContain(TOKEN);
    // The environment of the elevate call has no token.
    expect(readFileSync(path.join(fake.rec, "elevate.token"), "utf8")).toBe("");
  });

  /** The fake binary with a home for the hub account. */
  function hubAccount() {
    const fake = fakeBinary();
    const home = path.join(fake.dir, "home");
    mkdirSync(home);
    const conf = path.join(home, ".config/claude-rc-launcher");
    return { ...fake, conf, env: { ...fake.env, USER_PASSWD_LINE: passwdLine(home) } };
  }

  const accountFlags = [...hubFlags, "--hub-only", "--user", "kirill"];

  test("--hub-only writes the authentik values in the account's home, and names the sudo values for the nodes", () => {
    const fake = hubAccount();
    const outcome = runFake(fake, [...accountFlags, "--sudo"], { AUTHENTIK_TOKEN: TOKEN });
    expect(outcome.code).toBe(0);
    expect(fake.args("authentik.args")?.slice(-2)).toEqual(["--write-hub-config", fake.conf]);
    expect(fake.args("elevate.args")).toBeUndefined();
    expect(outcome.out).toContain("the hub runs no sessions. Set up sudo on each node");
    expect(outcome.out).toContain(`--sudo-client-id cid-1 --sudo-key-fingerprint ${FINGERPRINT}`);
  });

  test("--hub-only refuses --sudo-user, and a link in the config folder", () => {
    const fake = hubAccount();
    const user = runFake(fake, [...accountFlags, "--sudo", "--sudo-user", "alice"], { AUTHENTIK_TOKEN: TOKEN });
    expect(user).toMatchObject({ code: 2 });
    expect(user.out).toContain("--sudo-user does not work with --hub-only");
    mkdirSync(fake.conf, { recursive: true });
    symlinkSync("/nonexistent", path.join(fake.conf, "oidc-client.secret"));
    const link = runFake(fake, accountFlags, { AUTHENTIK_TOKEN: TOKEN });
    expect(link.code).toBe(1);
    expect(link.out).toContain("has a symbolic link");
    expect(fake.args("authentik.args")).toBeUndefined();
  });

  test("a failed authentik-setup stops the install with exit 1 and states what is done", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, hubFlags, { AUTHENTIK_TOKEN: TOKEN, FAKE_SETUP_FAIL: "1" });
    expect(outcome.code).toBe(1);
    expect(outcome.out).toContain("authentik said no");
    expect(outcome.out).toContain("the authentik setup failed");
    expect(outcome.out).toContain("The binary and the unit are installed. The service was not restarted.");
    expect(outcome.out).toContain("authentik was not fully set up");
    expect(outcome.out).toContain("it is safe to repeat");
    expect(outcome.out).not.toContain("Nothing else was set up");
    expect(existsSync(fake.dest)).toBe(true);
    expect(outcome.out).not.toContain(TOKEN);
  });

  test("hub --sudo with --sudo-user runs elevate install with the printed values, and the admin user as approver", () => {
    const fake = fakeBinary();
    const outcome = runFake(
      fake,
      [...hubFlags, "--admin-user", "alex", "--sudo", "--sudo-user", "alice", "--sudo-user", "bob"],
      { AUTHENTIK_TOKEN: TOKEN },
    );
    expect(outcome.code).toBe(0);
    expect(fake.args("authentik.args")).toContain("--sudo");
    expect(fake.args("elevate.args")).toEqual([
      "install",
      "--issuer",
      ISSUER,
      "--client-id",
      "cid-1",
      "--user",
      "alice",
      "--user",
      "bob",
      "--approver",
      "alex",
      "--key-fingerprint",
      FINGERPRINT,
    ]);
  });

  test("hub --sudo-approver replaces the admin user", () => {
    const fake = fakeBinary();
    runFake(
      fake,
      [
        ...hubFlags,
        "--admin-user",
        "alex",
        "--sudo",
        "--sudo-user",
        "alice",
        "--sudo-approver",
        "pat",
        "--sudo-approver",
        "sam",
      ],
      { AUTHENTIK_TOKEN: TOKEN },
    );
    const given = fake.args("elevate.args") ?? [];
    expect(given.join(" ")).toContain("--approver pat --approver sam --key-fingerprint");
    expect(given).not.toContain("alex");
  });

  test("hub --sudo without --sudo-user skips elevate install and names the command", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, [...hubFlags, "--sudo"], { AUTHENTIK_TOKEN: TOKEN });
    expect(outcome.code).toBe(0);
    expect(fake.args("elevate.args")).toBeUndefined();
    expect(outcome.out).toContain(`sudo ${fake.dest} elevate install --issuer ${ISSUER} --client-id cid-1`);
    expect(outcome.out).toContain(`--key-fingerprint ${FINGERPRINT}`);
  });

  test("a --sudo setup that prints no issuer line stops with an error", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, [...hubFlags, "--sudo", "--sudo-user", "alice", "--admin-user", "alex"], {
      AUTHENTIK_TOKEN: TOKEN,
      FAKE_NO_SUDO_LINES: "1",
    });
    expect(outcome.code).toBe(1);
    expect(outcome.out).toContain("did not print");
    expect(fake.args("elevate.args")).toBeUndefined();
  });

  test("hub --sudo-user without any approver stops before installing", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, [...hubFlags, "--sudo", "--sudo-user", "alice"], { AUTHENTIK_TOKEN: TOKEN });
    expect(outcome.code).toBe(2);
    expect(outcome.out).toContain("--sudo-approver or --admin-user");
    expect(existsSync(fake.dest)).toBe(false);
  });

  test("a failed elevate install on the hub warns, says authentik is set up, names the command and goes on", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, [...hubFlags, "--sudo", "--sudo-user", "alice", "--admin-user", "alex"], {
      AUTHENTIK_TOKEN: TOKEN,
      FAKE_ELEVATE_FAIL: "1",
    });
    expect(outcome.code).toBe(0);
    expect(outcome.out).toContain("warning: sudo approval was not set up");
    expect(outcome.out).toContain("authentik is already set up.");
    expect(outcome.out).toContain(
      `Run later: sudo ${fake.dest} elevate install --issuer ${ISSUER} --client-id cid-1 --user alice --approver alex --key-fingerprint ${FINGERPRINT}`,
    );
    // The install went on to the readiness check.
    expect(outcome.out).toContain("Not enabling the service yet");
  });

  test("a failed elevate install on a node warns with a pasteable command, and a value with a space is quoted", () => {
    const fake = fakeBinary();
    const flags = nodeFlags.map((item) => (item === "alex" ? "Alex Smith" : item));
    const outcome = runFake(fake, flags, { FAKE_ELEVATE_FAIL: "1" });
    expect(outcome.code).toBe(0);
    expect(outcome.out).toContain("warning: sudo approval was not set up");
    expect(outcome.out).not.toContain("authentik is already set up");
    expect(outcome.out).toContain("--approver Alex\\ Smith --key-fingerprint");
    expect(outcome.out).toContain("Not enabling the service yet");
  });

  test("the note for a hub without --sudo-user quotes its values", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, [...hubFlags, "--sudo"], { AUTHENTIK_TOKEN: TOKEN });
    expect(outcome.out).toContain("--user <name> --approver <name> --key-fingerprint");
  });

  test("a last sudo line without a newline still counts", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, [...hubFlags, "--sudo", "--sudo-user", "alice", "--admin-user", "alex"], {
      AUTHENTIK_TOKEN: TOKEN,
      FAKE_NO_NEWLINE: "1",
    });
    expect(outcome.code).toBe(0);
    expect(fake.args("elevate.args")?.slice(-2)).toEqual(["--key-fingerprint", FINGERPRINT]);
  });

  test("a value flag followed by another flag is a usage error", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, ["--service", "--authentik-url", "--public-url", "https://rc.example.com"]);
    expect(outcome.code).toBe(2);
    expect(outcome.out).toContain("--authentik-url needs a value");
    expect(existsSync(fake.dest)).toBe(false);
  });

  test("--authentik-url needs --public-url, and a node refuses it", () => {
    const fake = fakeBinary();
    const noPublic = runFake(fake, ["--service", "--authentik-url", "https://auth.example.com"], {
      AUTHENTIK_TOKEN: TOKEN,
    });
    expect(noPublic.code).toBe(2);
    expect(noPublic.out).toContain("--authentik-url needs --public-url");
    const onNode = runFake(fake, ["--node", ...hubFlags], { AUTHENTIK_TOKEN: TOKEN });
    expect(onNode.code).toBe(2);
    expect(onNode.out).toContain("--authentik-url works on a hub only");
  });

  const nodeFlags = [
    "--service",
    "--node",
    "--sudo",
    "--sudo-issuer",
    ISSUER,
    "--sudo-client-id",
    "cid-9",
    "--sudo-user",
    "alice",
    "--sudo-user",
    "bob",
    "--sudo-approver",
    "alex",
    "--sudo-key-fingerprint",
    FINGERPRINT,
  ];

  test("--node --sudo calls elevate install with every flag", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, nodeFlags);
    expect(outcome.code).toBe(0);
    expect(fake.args("elevate.args")).toEqual([
      "install",
      "--issuer",
      ISSUER,
      "--client-id",
      "cid-9",
      "--user",
      "alice",
      "--user",
      "bob",
      "--approver",
      "alex",
      "--key-fingerprint",
      FINGERPRINT,
    ]);
    expect(fake.args("authentik.args")).toBeUndefined();
  });

  test("--sudo-fix-sudoers passes --fix-sudoers to elevate install, and needs --sudo", () => {
    const fake = fakeBinary();
    runFake(fake, [...nodeFlags, "--sudo-fix-sudoers"]);
    expect(fake.args("elevate.args")?.at(-1)).toBe("--fix-sudoers");

    const other = fakeBinary();
    const outcome = runFake(other, ["--service", "--node", "--sudo-fix-sudoers"]);
    expect(outcome.code).toBe(2);
    expect(outcome.out).toContain("--sudo-fix-sudoers needs --sudo");
    expect(other.args("elevate.args")).toBeUndefined();
  });

  test("--node --sudo --user adds the sudoers line of the account, and runs a root-owned copy", () => {
    const fake = fakeBinary();
    const home = path.join(fake.work, "home-kirill");
    mkdirSync(home);
    const outcome = runFake(fake, [...nodeFlags, "--user", "kirill"], { USER_PASSWD_LINE: passwdLine(home) });
    expect(outcome.code).toBe(0);
    expect(fake.args("elevate.args")?.slice(-2)).toEqual(["--service-user", "kirill"]);
    expect(outcome.out).not.toContain(`${home}/.local/bin/claude-rc-launcher elevate`);
  });

  test("--node --sudo with --sudo-key-file passes the file", () => {
    const fake = fakeBinary();
    const flags = nodeFlags.slice(0, -2);
    runFake(fake, [...flags, "--sudo-key-file", "/root/key.jwk"]);
    expect(fake.args("elevate.args")?.slice(-2)).toEqual(["--key-file", "/root/key.jwk"]);
  });

  const deviceFlags = ["--service", "--node", "--sudo", "--sudo-user", "alice"];
  const FP_PHONE = "a".repeat(64);
  const FP_TABLET = "b".repeat(64);

  test("--node --sudo with devices only calls elevate install with no authentik flag", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, [
      ...deviceFlags,
      "--sudo-device-key",
      "/root/phone.jwk",
      "--sudo-device-fingerprint",
      FP_PHONE,
      "--sudo-device-name",
      "Phone",
    ]);
    expect(outcome.code).toBe(0);
    expect(fake.args("elevate.args")).toEqual([
      "install",
      "--user",
      "alice",
      "--device-key",
      "/root/phone.jwk",
      "--device-fingerprint",
      FP_PHONE,
      "--device-name",
      "Phone",
    ]);
  });

  test("--node --sudo with authentik and two devices passes each device with its own fingerprint", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, [
      ...nodeFlags,
      "--sudo-device-key",
      "/root/a.jwk",
      "--sudo-device-fingerprint",
      FP_PHONE,
      "--sudo-device-key",
      "/root/b.jwk",
      "--sudo-device-fingerprint",
      FP_TABLET,
    ]);
    expect(outcome.code).toBe(0);
    expect(fake.args("elevate.args")?.slice(-8)).toEqual([
      "--device-key",
      "/root/a.jwk",
      "--device-fingerprint",
      FP_PHONE,
      "--device-key",
      "/root/b.jwk",
      "--device-fingerprint",
      FP_TABLET,
    ]);
    expect(fake.args("elevate.args")).toContain("--key-fingerprint");
  });

  test("a device flag count that does not match, or a device flag without --sudo, stops with exit 2", () => {
    const cases: [string[], string][] = [
      [[...deviceFlags, "--sudo-device-key", "/k"], "--sudo-device-key needs --sudo-device-fingerprint"],
      [
        [
          ...deviceFlags,
          "--sudo-device-key",
          "/k",
          "--sudo-device-fingerprint",
          FP_PHONE,
          "--sudo-device-name",
          "A",
          "--sudo-device-name",
          "B",
        ],
        "--sudo-device-name",
      ],
      [[...deviceFlags, "--sudo-device-fingerprint", FP_PHONE], "--sudo-device-fingerprint needs --sudo-device-key"],
      [["--service", "--node", "--sudo-device-key", "/k"], "--sudo-device-key needs --sudo"],
      [
        [...deviceFlags, "--sudo-issuer", ISSUER, "--sudo-device-key", "/k", "--sudo-device-fingerprint", FP_PHONE],
        "--sudo needs --sudo-client-id",
      ],
      [deviceFlags, "--sudo-issuer"],
    ];

    for (const [flags, message] of cases) {
      const fake = fakeBinary();
      const outcome = runFake(fake, flags);
      expect(outcome.code).toBe(2);
      expect(outcome.out).toContain(message);
      expect(existsSync(fake.dest)).toBe(false);
    }
  });

  test("a node --sudo with a missing value stops with exit 2 before installing", () => {
    for (const drop of [
      "--sudo-issuer",
      "--sudo-client-id",
      "--sudo-user",
      "--sudo-approver",
      "--sudo-key-fingerprint",
    ]) {
      const fake = fakeBinary();
      const flags: string[] = [];

      for (let index = 0; index < nodeFlags.length; index += 1) {
        if (nodeFlags[index] === drop) index += 1;
        else flags.push(nodeFlags[index] ?? "");
      }

      const outcome = runFake(fake, flags);
      expect(outcome.code).toBe(2);
      expect(outcome.out).toContain(
        drop === "--sudo-key-fingerprint" ? "--sudo-key-fingerprint or --sudo-key-file" : `--sudo needs ${drop}`,
      );
      expect(existsSync(fake.dest)).toBe(false);
    }
  });

  test("a --sudo-* flag without --sudo stops with exit 2", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, ["--service", "--node", "--sudo-user", "alice"]);
    expect(outcome.code).toBe(2);
    expect(outcome.out).toContain("--sudo-user needs --sudo");
  });

  test("--sudo on a hub without --authentik-url stops with exit 2", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, ["--service", "--sudo"]);
    expect(outcome.code).toBe(2);
    expect(outcome.out).toContain("--sudo on a hub needs --authentik-url");
  });

  test("--interactive without a terminal stops with the message", () => {
    const fake = fakeBinary();
    const outcome = runFake(fake, ["--service", "--interactive"]);
    expect(outcome.code).toBe(1);
    expect(outcome.out).toContain("--interactive needs a terminal");
    expect(existsSync(fake.dest)).toBe(false);
  });

  test("--interactive without --service is an error", () => {
    const fake = fakeBinary();
    expect(runFake(fake, ["--interactive"]).code).toBe(2);
  });
});

describe.skipIf(process.platform !== "linux")("install-binary.sh and the sshd drop-in", () => {
  const dest = (env: { PREFIX: string }) => path.join(env.PREFIX, "bin/claude-rc-launcher");

  test("--service names the sshd drop-in step and does not run it under SKIP_SYSTEMCTL", () => {
    const { bin, env } = setup();
    const outcome = run(["--service", bin], env);
    expect(outcome.code).toBe(0);
    expect(outcome.out).toContain(`Would install the sshd drop-in: ${dest(env)} sshd-dropin install`);
  });

  test("--service --node names the same step", () => {
    const { bin, env } = setup();
    const outcome = run(["--service", "--node", bin], env);
    expect(outcome.code).toBe(0);
    expect(outcome.out).toContain(`Would install the sshd drop-in: ${dest(env)} sshd-dropin install`);
  });

  test("--no-sshd skips the sshd drop-in", () => {
    const { bin, env } = setup();
    const outcome = run(["--service", "--no-sshd", bin], env);
    expect(outcome.code).toBe(0);
    expect(outcome.out).toContain("Skipped the sshd drop-in (--no-sshd)");
    expect(outcome.out).not.toContain("Would install the sshd drop-in");
  });

  test("--no-sshd without --service is an error", () => {
    const { bin, env } = setup();
    const outcome = run(["--no-sshd", bin], env);
    expect(outcome.code).toBe(2);
    expect(outcome.out).toContain("--no-sshd requires --service");
  });

  test("without --service the script names no sshd drop-in step", () => {
    const { bin, env } = setup();
    expect(run([bin], env).out).not.toContain("sshd drop-in");
  });

  test("a failed drop-in warns, names the command and goes on", () => {
    const { dir, bin, env } = setup();
    // A fake systemctl first on PATH, so the script runs its systemctl steps without touching the real systemd. The
    // installed stub binary cannot run, so the drop-in step fails like a real failure.
    const shims = path.join(dir, "shims");
    const log = path.join(dir, "systemctl.log");
    mkdirSync(shims);
    writeFileSync(path.join(shims, "systemctl"), `#!/usr/bin/env bash\necho "$*" >> "${log}"\n`, { mode: 0o755 });
    const outcome = Bun.spawnSync(["bash", script, "--service", bin], {
      env: { ...process.env, ...env, SKIP_SYSTEMCTL: "", PATH: `${shims}:${process.env.PATH ?? ""}` },
    });
    const out = outcome.stdout.toString() + outcome.stderr.toString();
    expect(outcome.exitCode).toBe(0);
    expect(out).toContain(
      `warning: the sshd drop-in was not installed. Run later: sudo ${dest(env)} sshd-dropin install`,
    );
    expect(out).not.toContain("Would install the sshd drop-in");
    expect(out).toContain("Not enabling the service yet");
    expect(readFileSync(log, "utf8")).toBe("daemon-reload\n");
  });

  test("a drop-in call that never ends is killed at the time limit and the install goes on", () => {
    const { dir, env } = setup();
    // A real ELF as the source binary, so the magic check passes. `bash sshd-dropin install` then runs the stand-in
    // file in the working folder, which never exits: like an older launcher that starts the server.
    const bin = path.join(dir, "real-elf");
    copyFileSync("/bin/bash", bin);
    const work = path.join(dir, "work");
    const pidFile = path.join(dir, "pid");
    mkdirSync(work);
    writeFileSync(path.join(work, "sshd-dropin"), `echo $$ > "${pidFile}"\nexec sleep 300\n`);
    const shims = path.join(dir, "shims");
    const log = path.join(dir, "systemctl.log");
    mkdirSync(shims);
    writeFileSync(path.join(shims, "systemctl"), `#!/usr/bin/env bash\necho "$*" >> "${log}"\n`, { mode: 0o755 });
    const started = Date.now();
    const outcome = Bun.spawnSync(["bash", script, "--service", bin], {
      cwd: work,
      timeout: 15_000,
      env: {
        ...process.env,
        ...env,
        SKIP_SYSTEMCTL: "",
        SSHD_DROPIN_TIMEOUT: "1",
        PATH: `${shims}:${process.env.PATH ?? ""}`,
      },
    });
    const out = outcome.stdout.toString() + outcome.stderr.toString();
    expect(outcome.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(12_000);
    expect(out).toContain(
      `warning: the sshd drop-in step did not end within 1 s (an older claude-rc-launcher has no sshd-dropin command and starts the server instead). Run later: sudo ${dest(env)} sshd-dropin install`,
    );
    expect(out).toContain("Not enabling the service yet");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(0);
    let gone = "";

    try {
      process.kill(pid, 0);
    } catch (error) {
      gone = String((error as NodeJS.ErrnoException).code);
    }

    expect(gone).toBe("ESRCH");
  });
});
