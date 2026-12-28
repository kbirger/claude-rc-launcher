import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyLocal, loadConfigFile, resolveConfigPath } from "../../src/config/file";
import { ConfigError, HUB_STATE_DIR, parseConfig } from "../../src/config/parse";
import type { Config, ConfigIo, OidcUserAuth } from "../../src/config/parse";
import { LINUX_CONFIG_DEFAULTS } from "../../src/platform/linux/config";
import { defined } from "../support";

const oa = (config: Config) => config.userAuth as OidcUserAuth;
const io: ConfigIo = { readFile: () => "x".repeat(40) };
const linux = { defaults: LINUX_CONFIG_DEFAULTS };

const base = () => ({
  public_url: "https://rc.example.com",
  user_auth: {
    mode: "oidc",
    session_secret_file: "session.secret",
    oidc: { issuer: "https://auth.example.com/application/o/rc/", client_id: "id", client_secret_file: "oidc.secret" },
  },
});

const withOidc = (record: Record<string, unknown>) => {
  const harness = base();
  return { ...harness, user_auth: { ...harness.user_auth, oidc: { ...harness.user_auth.oidc, ...record } } };
};

const problems = (raw: unknown): string => {
  try {
    parseConfig(raw, io, linux);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }

  throw new Error("no throw");
};

describe("parseConfig", () => {
  test("defaults", () => {
    const config = parseConfig(base(), io, linux);
    expect(config.mode).toBe("hub");
    expect(config.name).toBe(os.hostname());
    expect(config.port).toBe(8080);
    expect(config.host).toBe("0.0.0.0");
    expect(config.scope).toBe("system");
    expect(config.unitDir).toBe("/etc/systemd/system");
    expect(config.claudeRcArgs).toEqual(["--spawn", "same-dir"]);
    expect(config.claudeBin).toBe("/root/.local/bin/claude");
    expect(config.roots).toEqual(["/root"]);
    expect(config.serviceUser).toBe("root");
    expect(config.serviceHome).toBe("/root");
    expect(config.namePrefix).toBe("");
    expect(config.sshAuthSock).toBeUndefined();
    expect(oa(config).oidc.allowInsecure).toBe(false);
    expect(oa(config).oidc.clientSecret).toHaveLength(40);
  });

  test("[instance] keys map to fields; user scope defaults unit dir; home defaults to /home/<user>", () => {
    const config = parseConfig(
      {
        ...base(),
        name: "box",
        port: 9000,
        host: "127.0.0.1",
        instance: {
          roots: ["/a", "/b"],
          scope: "user",
          service_user: "bob",
          claude_bin: "/opt/claude",
          claude_rc_args: ["--x"],
          name_prefix: "p-",
          ssh_auth_sock: "/s",
          service_path: "/bin",
        },
      },
      io,
      { defaults: LINUX_CONFIG_DEFAULTS },
    );
    expect(config).toMatchObject({
      name: "box",
      port: 9000,
      host: "127.0.0.1",
      roots: ["/a", "/b"],
      scope: "user",
      serviceUser: "bob",
      serviceHome: "/home/bob",
      unitDir: "/home/bob/.config/systemd/user",
      claudeBin: "/opt/claude",
      claudeRcArgs: ["--x"],
      namePrefix: "p-",
      sshAuthSock: "/s",
      servicePath: "/bin",
    });
  });

  test("instance.install_skill is on by default, can be turned off, and must be a boolean", () => {
    expect(parseConfig(base(), io, linux).installSkill).toBe(true);
    expect(parseConfig({ ...base(), instance: { install_skill: false } }, io, linux).installSkill).toBe(false);
    expect(parseConfig({ ...base(), instance: { install_skill: true } }, io, linux).installSkill).toBe(true);
    expect(problems({ ...base(), instance: { install_skill: "no" } })).toContain(
      "instance.install_skill must be true or false",
    );
  });

  test("instance.install_ssh_config is on by default, can be turned off, and must be a boolean", () => {
    expect(parseConfig(base(), io, linux).installSshConfig).toBe(true);
    expect(parseConfig({ ...base(), instance: { install_ssh_config: false } }, io, linux).installSshConfig).toBe(false);
    expect(parseConfig({ ...base(), instance: { install_ssh_config: true } }, io, linux).installSshConfig).toBe(true);
    expect(problems({ ...base(), instance: { install_ssh_config: "no" } })).toContain(
      "instance.install_ssh_config must be true or false",
    );
  });

  test("instance.allowed_run_as is left unset when missing, takes a list or * alone, and checks the names", () => {
    const allowed = (instance: Record<string, unknown>) => parseConfig({ ...base(), instance }, io, linux).allowedRunAs;
    // Missing: the entry point picks the default, which depends on whether the node runs as root.
    expect(allowed({})).toBeUndefined();
    expect(allowed({ allowed_run_as: ["kirill", "root"] })).toEqual(["kirill", "root"]);
    expect(allowed({ allowed_run_as: ["*"] })).toBe("any");
    expect(problems({ ...base(), instance: { allowed_run_as: ["*", "root"] } })).toContain(
      'instance.allowed_run_as: "*" must be the only entry',
    );
    expect(problems({ ...base(), instance: { allowed_run_as: ["bad/name"] } })).toContain(
      "instance.allowed_run_as has an invalid account name: bad/name",
    );
    expect(problems({ ...base(), instance: { allowed_run_as: [] } })).toContain(
      "instance.allowed_run_as must not be empty",
    );
  });

  test("unknown keys are errors naming the dotted path", () => {
    expect(problems({ ...base(), instance: { rootz: ["/a"] } })).toContain("instance.rootz");
    expect(problems({ ...base(), trust_proxy: true })).toContain("trust_proxy");
    expect(problems(withOidc({ client_secret: "inline" }))).toContain("user_auth.oidc.client_secret");
  });

  test("missing required keys are all named in one error", () => {
    const item = problems({});
    expect(item).toContain("public_url");
    expect(item).toContain("user_auth");
    const count = problems({ public_url: "https://x", user_auth: { mode: "oidc", oidc: {} } });
    for (const key of [
      "user_auth.oidc.issuer",
      "user_auth.oidc.client_id",
      "user_auth.oidc.client_secret_file",
      "user_auth.session_secret_file",
    ])
      expect(count).toContain(key);
  });

  test("user_auth.mode is required and has no unauthenticated value", () => {
    expect(problems({ public_url: "https://x", user_auth: {} })).toContain("user_auth.mode");
    expect(problems({ public_url: "https://x", user_auth: { mode: "none" } })).toContain("user_auth.mode");
  });

  test("allowed_users: array of strings; empty array rejected naming the key", () => {
    const harness = base();
    expect(
      oa(parseConfig({ ...harness, user_auth: { ...harness.user_auth, allowed_users: ["kir"] } }, io, linux))
        .allowedUsers,
    ).toEqual(["kir"]);
    expect(problems({ ...harness, user_auth: { ...harness.user_auth, allowed_users: [] } })).toContain(
      "user_auth.allowed_users",
    );
    expect(oa(parseConfig(harness, io, linux)).allowedUsers).toBeUndefined();
  });

  test("role keys have defaults", () => {
    const oidcUserAuth = oa(parseConfig(base(), io, linux));
    expect(oidcUserAuth.roles).toEqual({ claim: "clauderc_role", scope: "clauderc", defaultRole: "read", map: {} });
    expect(oidcUserAuth.sessionTtlHours).toBe(12);
  });

  test("role keys parse", () => {
    const harness = base();
    const oidcUserAuth = oa(
      parseConfig(
        {
          ...harness,
          user_auth: {
            ...harness.user_auth,
            default_role: "admin",
            role_claim: "groups",
            role_scope: "",
            session_ttl_hours: 3,
            role_map: { "clauderc-admins": "admin", off: "none" },
          },
        },
        io,
        { defaults: LINUX_CONFIG_DEFAULTS },
      ),
    );
    expect(oidcUserAuth.roles).toEqual({
      claim: "groups",
      scope: undefined,
      defaultRole: "admin",
      map: { "clauderc-admins": "admin", off: "none" },
    });
    expect(oidcUserAuth.sessionTtlHours).toBe(3);
  });

  test("bad role keys are errors naming the key", () => {
    const harness = base();
    const ua = (record: Record<string, unknown>) => ({ ...harness, user_auth: { ...harness.user_auth, ...record } });
    expect(problems(ua({ default_role: "none" }))).toContain("user_auth.default_role");
    expect(problems(ua({ default_role: "root" }))).toContain("user_auth.default_role");
    expect(problems(ua({ role_map: { guest: "root" } }))).toContain("user_auth.role_map.guest");
    expect(problems(ua({ session_ttl_hours: 0 }))).toContain("user_auth.session_ttl_hours");
    expect(problems(ua({ session_ttl_hours: 1.5 }))).toContain("user_auth.session_ttl_hours");
    expect(problems(ua({ session_ttl_hours: "12" }))).toContain("user_auth.session_ttl_hours");
    expect(problems(ua({ role_scope: 5 }))).toContain("user_auth.role_scope");
  });

  test("short session secret", () => {
    const short: ConfigIo = { readFile: (file) => (file.includes("session") ? "short" : "x".repeat(40)) };
    expect(() => parseConfig(base(), short, linux)).toThrow(/session_secret_file.*32/);
  });

  test("OIDC issuer transport", () => {
    expect(problems(withOidc({ issuer: "http://auth.example.com" }))).toMatch(
      /user_auth\.oidc\.issuer must be https.*allow_insecure/,
    );
    expect(problems(withOidc({ issuer: "ftp://auth.example.com" }))).toContain("issuer");
    for (const item of ["http://localhost:9000", "http://127.0.0.1:9000/x", "http://[::1]:9000"])
      expect(oa(parseConfig(withOidc({ issuer: item }), io, linux)).oidc.issuer).toBe(item);
    const config = parseConfig(withOidc({ issuer: "http://auth.example.com", allow_insecure: true }), io, linux);
    expect(oa(config).oidc.allowInsecure).toBe(true);
    expect(problems(withOidc({ issuer: "http://localhost.evil.com" }))).toContain("issuer");
  });

  test("roots and claude_bin must be absolute; claude_rc_args an array of strings", () => {
    expect(problems({ ...base(), instance: { roots: ["/a", "rel/path"] } })).toContain("rel/path");
    expect(problems({ ...base(), instance: { claude_bin: "claude" } })).toContain("instance.claude_bin");
    expect(problems({ ...base(), instance: { claude_rc_args: "--a --b" } })).toContain("instance.claude_rc_args");
    expect(problems({ ...base(), instance: { claude_rc_args: [1] } })).toContain("instance.claude_rc_args");
  });
});

describe("LINUX_CONFIG_DEFAULTS", () => {
  test("derive the systemd paths from the service user and scope", () => {
    const config = parseConfig(
      {
        mode: "node",
        tls: { names: ["pi.internal"] },
        node_auth: { secret: [{ sha256: "a".repeat(64) }] },
        instance: { scope: "user", service_user: "kim" },
      },
      io,
      { defaults: LINUX_CONFIG_DEFAULTS },
    );

    expect(config.unitDir).toBe("/home/kim/.config/systemd/user");
    expect(config.servicePath.startsWith("/home/kim/.local/bin:")).toBe(true);
  });
});

describe("explicit defaults", () => {
  test("parseConfig needs the defaults of a platform", () => {
    // @ts-expect-error defaults is required
    expect(() => parseConfig({}, io)).toThrow();
  });

  test("a hub parsed with the Linux defaults has the hub state folder", () => {
    expect(parseConfig(base(), io, { defaults: LINUX_CONFIG_DEFAULTS }).stateDir).toBe(HUB_STATE_DIR);
  });
});

describe("node mode config", () => {
  const nodeBase = () => ({
    mode: "node",
    tls: { state_dir: "/var/lib/rc", names: ["pi.internal", "10.0.0.9"] },
    node_auth: { secret: [{ sha256: "a".repeat(64) }] },
  });
  const node = (record: Record<string, unknown> = {}) => ({ ...nodeBase(), ...record });

  const K1 = Buffer.alloc(32, 1).toString("base64url");
  const K2 = Buffer.alloc(32, 2).toString("base64url");
  test("a valid node file parses; hub keys keep their order", () => {
    const config = parseConfig(
      node({ node_auth: { hub_key: [{ public_key: K1 }, { public_key: K2 }], secret: [{ sha256: "b".repeat(64) }] } }),
      io,
      { defaults: LINUX_CONFIG_DEFAULTS },
    );
    expect(config.mode).toBe("node");
    expect(config.publicUrl).toBe("");
    expect(config.userAuth).toBeUndefined();
    expect(config.node).toEqual({
      tls: { stateDir: "/var/lib/rc", names: ["pi.internal", "10.0.0.9"] },
      auth: { hubKeys: [K1, K2], secretHashes: ["b".repeat(64)] },
    });
  });
  test("state_dir defaults to /var/lib/claude-rc-launcher", () => {
    const harness = nodeBase();
    expect(defined(parseConfig({ ...harness, tls: { names: ["x"] } }, io, linux).node).tls.stateDir).toBe(
      "/var/lib/claude-rc-launcher",
    );
  });
  test("[tls] and names are required and non-empty; a node_auth method is required", () => {
    expect(problems({ mode: "node", node_auth: nodeBase().node_auth })).toContain("tls");
    expect(problems(node({ tls: { names: [] } }))).toContain("tls.names");
    expect(problems(node({ tls: { state_dir: "/x" } }))).toContain("tls.names");
    expect(problems({ mode: "node", tls: nodeBase().tls })).toContain("node_auth");
    expect(problems(node({ node_auth: {} }))).toContain("node_auth");
  });
  test("node_auth validation: sha256 is 64 hex, public_key is 32 bytes of base64url", () => {
    expect(problems(node({ node_auth: { secret: [{ sha256: "xyz" }] } }))).toContain("node_auth.secret[0].sha256");
    expect(problems(node({ node_auth: { hub_key: [{ public_key: K1 }, { public_key: "AAAA" }] } }))).toContain(
      "node_auth.hub_key[1].public_key",
    );
    expect(problems(node({ node_auth: { hub_key: [{ public_key: "not base64url!" }] } }))).toContain(
      "node_auth.hub_key[0].public_key",
    );
    expect(problems(node({ node_auth: { hub_key: [{}] } }))).toContain("node_auth.hub_key[0].public_key");
  });
  test("[node_auth.oidc] is rejected and points to node_auth.hub_key", () => {
    expect(
      problems(
        node({ node_auth: { oidc: { jwks_url: "https://a/j", issuer: "i", audience: "a", caller_value: "c" } } }),
      ),
    ).toContain("node_auth.hub_key");
  });
  test("a node needs a hub_key or a secret", () => {
    expect(
      defined(parseConfig(node({ node_auth: { hub_key: [{ public_key: K1 }] } }), io, linux).node).auth.hubKeys,
    ).toEqual([K1]);
    expect(defined(parseConfig(node(), io, linux).node).auth.secretHashes).toHaveLength(1);
  });
  test("hub-only keys in a node file name each key", () => {
    for (const [key, value] of [
      ["public_url", "https://x"],
      ["user_auth", {}],
      ["hub_auth", {}],
      ["hosts", []],
    ] as const)
      expect(problems(node({ [key]: value }))).toContain(key);
  });
  test("a hub file with [hub_auth] fails and says it was removed in favour of hub_key", () => {
    const item = problems({ ...base(), hub_auth: { oidc: { token_url: "https://a/t", client_id: "h" } } });
    expect(item).toContain("hub_auth was removed");
    expect(item).toContain("hub_key");
  });
  test("[tls] or [node_auth] in a hub file is an error", () => {
    expect(problems({ ...base(), tls: { names: ["x"] } })).toContain("tls");
    expect(problems({ ...base(), node_auth: {} })).toContain("node_auth");
  });
  test("mode other than hub/node is an error", () => {
    expect(problems({ ...base(), mode: "relay" })).toContain("mode");
  });
});

describe("loadConfigFile", () => {
  const dir = () => mkdtempSync(path.join(os.tmpdir(), "rc-cfg-"));
  const toml = `
public_url = "https://rc.example.com"
[user_auth]
mode = "oidc"
session_secret_file = "session.secret"
[user_auth.oidc]
issuer = "https://auth.example.com/o/rc/"
client_id = "id"
client_secret_file = "oidc.secret"
`;

  function setup(secretMode = 0o600) {
    const tmp = dir();
    writeFileSync(path.join(tmp, "config.toml"), toml);
    writeFileSync(path.join(tmp, "session.secret"), "s".repeat(40) + "\n");
    writeFileSync(path.join(tmp, "oidc.secret"), "client-secret\n");
    if (process.platform !== "win32")
      for (const entry of ["session.secret", "oidc.secret"]) chmodSync(path.join(tmp, entry), secretMode);
    return tmp;
  }

  test("parses TOML, resolves relative files against the config dir, trims one trailing newline", () => {
    const harness = setup();
    const config = loadConfigFile(path.join(harness, "config.toml"), linux);
    expect(oa(config).oidc.clientSecret).toBe("client-secret");
    expect(oa(config).sessionSecret).toBe("s".repeat(40));
  });

  test.skipIf(process.platform === "win32")("rejects a group-readable secret file naming that file", () => {
    const harness = setup(0o640);
    expect(() => loadConfigFile(path.join(harness, "config.toml"), linux)).toThrow(/oidc\.secret|session\.secret/);
  });

  test("invalid TOML and missing file are ConfigErrors", () => {
    const tmp = dir();
    writeFileSync(path.join(tmp, "bad.toml"), "this is = = not toml [");
    expect(() => loadConfigFile(path.join(tmp, "bad.toml"), linux)).toThrow(ConfigError);
    expect(() => loadConfigFile(path.join(tmp, "missing.toml"), linux)).toThrow(ConfigError);
  });
});

describe("resolveConfigPath", () => {
  test("--config beats env beats default", () => {
    expect(resolveConfigPath(["bun", "x", "--config", "a.toml"], { CLAUDE_RC_CONFIG: "b.toml" })).toBe("a.toml");
    expect(resolveConfigPath(["bun", "x"], { CLAUDE_RC_CONFIG: "b.toml" })).toBe("b.toml");
    expect(resolveConfigPath(["bun", "x"], {})).toBe("/etc/claude-rc-launcher/config.toml");
  });
});

describe("applyLocal", () => {
  const hub = () => parseConfig({ ...base(), port: 8181 }, io, linux);
  test("without --local the config is unchanged", () => {
    const cfg = hub();
    expect(applyLocal(cfg, ["bun", "x"])).toBe(cfg);
  });
  test("--local sets the public URL to http://localhost:<port>", () => {
    expect(applyLocal(hub(), ["bun", "x", "--local"]).publicUrl).toBe("http://localhost:8181");
  });
  test("--local follows the configured port", () => {
    expect(applyLocal(parseConfig({ ...base(), port: 9000 }, io, linux), ["--local"]).publicUrl).toBe(
      "http://localhost:9000",
    );
  });
  test("--local on a node is an error", () => {
    expect(() => applyLocal({ ...hub(), mode: "node" }, ["--local"])).toThrow(ConfigError);
  });
});

describe("hub state_dir and [cli_auth]", () => {
  const cli = (record: Record<string, unknown> = {}) => ({
    ...base(),
    cli_auth: {
      oidc: {
        issuer: "https://auth.example.com/application/o/cli/",
        client_id: "cli",
        jwks_url: "https://auth.example.com/application/o/cli/jwks/",
        ...record,
      },
    },
  });
  test("state_dir defaults to /var/lib/claude-rc-launcher and is read when set", () => {
    expect(parseConfig(base(), io, linux).stateDir).toBe("/var/lib/claude-rc-launcher");
    expect(parseConfig({ ...base(), state_dir: "/x" }, io, linux).stateDir).toBe("/x");
  });
  test("a relative state_dir is a problem naming state_dir", () => {
    expect(problems({ ...base(), state_dir: "rel" })).toContain("state_dir must be an absolute path");
  });
  test("[cli_auth.oidc] parses issuer, client_id and jwks_url; absent means undefined", () => {
    expect(parseConfig(base(), io, linux).cliAuth).toBeUndefined();
    expect(parseConfig(cli(), io, linux).cliAuth).toEqual({
      issuer: "https://auth.example.com/application/o/cli/",
      clientId: "cli",
      jwksUrl: "https://auth.example.com/application/o/cli/jwks/",
    });
  });
  test("cli_auth needs all three keys", () => {
    for (const key of ["issuer", "client_id", "jwks_url"]) {
      const oidc: Record<string, unknown> = { ...cli().cli_auth.oidc };
      Reflect.deleteProperty(oidc, key);
      expect(problems({ ...base(), cli_auth: { oidc } })).toContain(`cli_auth.oidc.${key} is required`);
    }

    expect(problems({ ...base(), cli_auth: {} })).toContain("cli_auth.oidc is required");
  });
  test("cli_auth rejects secret keys", () => {
    expect(problems(cli({ client_secret_file: "x" }))).toContain("unknown key cli_auth.oidc.client_secret_file");
    expect(problems({ ...cli(), cli_auth: { ...cli().cli_auth, token_secret_file: "x" } })).toContain(
      "unknown key cli_auth.token_secret_file",
    );
  });
  test("cli_auth.oidc.issuer must be https; loopback http and allow_insecure are the only exceptions", () => {
    expect(problems(cli({ issuer: "http://auth.example.com/o/" }))).toContain("cli_auth.oidc.issuer must be https");
    expect(parseConfig(cli({ issuer: "http://127.0.0.1:9000/o/" }), io, linux).cliAuth?.issuer).toBe(
      "http://127.0.0.1:9000/o/",
    );
    expect(
      parseConfig(cli({ issuer: "http://auth.example.com/o/", allow_insecure: true }), io, linux).cliAuth,
    ).toBeDefined();
  });
  test("cli_auth.oidc.jwks_url must be https", () => {
    expect(problems(cli({ jwks_url: "http://auth.example.com/jwks/" }))).toContain(
      "cli_auth.oidc.jwks_url must be https",
    );
  });
  test("node mode rejects cli_auth and top-level state_dir", () => {
    const node = { mode: "node", tls: { names: ["n"] }, node_auth: { secret: [{ sha256: "a".repeat(64) }] } };
    expect(problems({ ...node, cli_auth: {} })).toContain("cli_auth is not allowed in node mode");
    expect(problems({ ...node, state_dir: "/x" })).toContain("state_dir is not allowed in node mode");
  });
});

describe("hub [sudo]", () => {
  const sudo = (record: Record<string, unknown> = {}) => ({
    ...base(),
    sudo: {
      issuer: "https://auth.example.com/application/o/sudo/",
      client_id: "sudo-client",
      client_secret_file: "sudo.secret",
      ...record,
    },
  });
  test("absent means sudo is off", () => {
    expect(parseConfig(base(), io, linux).sudo).toBeUndefined();
  });
  test("parses issuer, client_id and the secret file", () => {
    expect(parseConfig(sudo(), io, linux).sudo).toEqual({
      issuer: "https://auth.example.com/application/o/sudo/",
      clientId: "sudo-client",
      clientSecret: "x".repeat(40),
    });
  });
  test("every key is required", () => {
    for (const key of ["issuer", "client_id", "client_secret_file"]) {
      const record: Record<string, unknown> = { ...sudo().sudo };
      Reflect.deleteProperty(record, key);
      expect(problems({ ...base(), sudo: record })).toContain(`sudo.${key} is required`);
    }
  });
  test("an http issuer is a problem", () => {
    expect(problems(sudo({ issuer: "http://auth.example.com/o/" }))).toContain("sudo.issuer must be https");
  });
  test("an unknown key is a problem", () => {
    expect(problems(sudo({ allow_insecure: true }))).toContain("unknown key sudo.allow_insecure");
  });
  test("node mode rejects sudo", () => {
    const node = { mode: "node", tls: { names: ["n"] }, node_auth: { secret: [{ sha256: "a".repeat(64) }] } };
    expect(problems({ ...node, sudo: {} })).toContain("sudo is not allowed in node mode");
  });
});

describe("[authentik_blueprint]", () => {
  const table = (record: Record<string, unknown> = {}) => ({
    ...base(),
    authentik_blueprint: {
      folder: "/opt/authentik/blueprints/claude-rc",
      url: "https://auth.example.com",
      token_file: "/etc/claude-rc-launcher/updater.token",
      ...record,
    },
  });
  const node = { mode: "node", tls: { names: ["n"] }, node_auth: { secret: [{ sha256: "a".repeat(64) }] } };

  test("absent means the node does not touch authentik", () => {
    expect(parseConfig(base(), io, linux).authentik).toBeUndefined();
  });
  test("parses the folder, the url and the path of the token file, and holds no token", () => {
    expect(parseConfig(table(), io, linux).authentik).toEqual({
      folder: "/opt/authentik/blueprints/claude-rc",
      url: "https://auth.example.com",
      tokenFile: "/etc/claude-rc-launcher/updater.token",
    });
  });
  test("an unreadable token file does not stop the config", () => {
    const reads: string[] = [];

    const failing: ConfigIo = {
      readFile: (file) => {
        reads.push(file);
        if (file === "/etc/claude-rc-launcher/updater.token") throw new Error("cannot read: file not found");
        return "x".repeat(40);
      },
    };

    expect(parseConfig(table(), failing, linux).authentik?.tokenFile).toBe("/etc/claude-rc-launcher/updater.token");
    expect(reads).not.toContain("/etc/claude-rc-launcher/updater.token");
  });
  test("a relative token_file is a problem", () => {
    expect(problems(table({ token_file: "updater.token" }))).toContain(
      "authentik_blueprint.token_file must be an absolute path",
    );
  });
  test("it is allowed in node mode", () => {
    const record = table().authentik_blueprint;
    expect(parseConfig({ ...node, authentik_blueprint: record }, io, linux).authentik?.url).toBe(
      "https://auth.example.com",
    );
  });
  test("a relative folder is a problem", () => {
    expect(problems(table({ folder: "blueprints/claude-rc" }))).toContain(
      "authentik_blueprint.folder must be an absolute path",
    );
  });
  test("every key is required", () => {
    for (const key of ["folder", "url", "token_file"]) {
      const record: Record<string, unknown> = { ...table().authentik_blueprint };
      Reflect.deleteProperty(record, key);
      expect(problems({ ...base(), authentik_blueprint: record })).toContain(`authentik_blueprint.${key} is required`);
    }
  });
  test("an unknown key is a problem", () => {
    expect(problems(table({ extra: 1 }))).toContain("unknown key authentik_blueprint.extra");
  });
});
