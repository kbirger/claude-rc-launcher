import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigError, hostUrlProblem, isHubOnly, parseConfig } from "../../src/config/parse";
import type { ConfigIo } from "../../src/config/parse";
import { ensureNodeCert } from "../../src/hosts/tls";
import { LINUX_CONFIG_DEFAULTS } from "../../src/platform/linux/config";
import { WINDOWS_CONFIG_DEFAULTS } from "../../src/platform/windows/config";

// These tests pin every message and default of `parseConfig`, section by section, so the parser can be split safely.

const files: Record<string, string> = {};
const io: ConfigIo = { readFile: (file) => files[file] ?? "x".repeat(40) };
const linux = { defaults: LINUX_CONFIG_DEFAULTS };
const windows = { defaults: WINDOWS_CONFIG_DEFAULTS };
const PREFIX = "Invalid configuration: ";
const SHA = "a".repeat(64);

const failure = (raw: unknown, opts = linux): string => {
  try {
    parseConfig(raw, io, opts);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }

  throw new Error("no throw");
};

const list = (...items: string[]) => PREFIX + items.join("; ");

const oidcAuth = (record: Record<string, unknown> = {}) => ({
  mode: "oidc",
  session_secret_file: "session.secret",
  oidc: { issuer: "https://auth.example.com/o/rc/", client_id: "id", client_secret_file: "oidc.secret" },
  ...record,
});

const hub = (record: Record<string, unknown> = {}) => ({
  public_url: "https://rc.example.com",
  user_auth: oidcAuth(),
  ...record,
});

const proxyAuth = (record: Record<string, unknown> = {}) => ({
  mode: "proxy-jwt",
  proxy_jwt: {
    header: "X-Auth-Jwt",
    jwks_url: "https://auth.example.com/jwks/",
    issuer: "https://auth.example.com/",
    audience: "rc",
    ...record,
  },
});

const nodeFile = (record: Record<string, unknown> = {}) => ({
  mode: "node",
  tls: { names: ["n.internal"] },
  node_auth: { secret: [{ sha256: SHA }] },
  ...record,
});

describe("parseConfig: the file as a whole", () => {
  test("a value that is not a table is rejected", () => {
    for (const raw of [[], null, "text", 5, undefined]) expect(failure(raw)).toBe(list("config must be a TOML table"));
  });

  test("an empty file lists what a hub needs, in order", () => {
    expect(failure({})).toBe(list("public_url is required", "user_auth is required"));
  });

  test("a mode other than hub or node is an error and reads as a hub", () => {
    expect(failure({ mode: "relay" })).toBe(
      list('mode must be "hub" or "node"', "public_url is required", "user_auth is required"),
    );
    expect(failure({ mode: 3, ...hub() })).toBe(list("mode must be a non-empty string"));
  });

  test("the platform picks the mode when the file has none", () => {
    expect(parseConfig(nodeFile({ mode: undefined }), io, windows).mode).toBe("node");
    expect(parseConfig(hub({ mode: undefined }), io, linux).mode).toBe("hub");
  });

  test("a platform without hubs refuses an explicit hub", () => {
    expect(failure({ mode: "hub", ...hub() }, windows)).toBe(
      list('mode must be "node": a Windows machine runs as a node only'),
    );
  });

  test("port, host and name have defaults and are checked", () => {
    const config = parseConfig(hub(), io, linux);
    expect([config.name, config.port, config.host]).toEqual([os.hostname(), 8080, "0.0.0.0"]);
    expect(failure(hub({ port: 0 }))).toBe(list("port is invalid: 0"));
    expect(failure(hub({ port: 70000 }))).toBe(list("port is invalid: 70000"));
    expect(failure(hub({ port: "80" }))).toBe(list("port is invalid: 80"));
    expect(failure(hub({ port: 1.5 }))).toBe(list("port is invalid: 1.5"));
    expect(failure(hub({ host: "" }))).toBe(list("host must be a non-empty string"));
    expect(failure(hub({ name: 4 }))).toBe(list("name must be a non-empty string"));
  });

  test("public_url is read in hub mode and refused in node mode", () => {
    expect(parseConfig(hub(), io, linux).publicUrl).toBe("https://rc.example.com");
    expect(parseConfig(nodeFile(), io, linux).publicUrl).toBe("");
    expect(failure(nodeFile({ public_url: "https://x" }))).toBe(list("public_url is not allowed in node mode"));
  });

  test("a hub file with node sections names each of them, after the hub sections", () => {
    expect(failure(hub({ tls: {}, node_auth: {}, hub_auth: {} }))).toBe(
      list(
        "tls is only allowed in node mode",
        "node_auth is only allowed in node mode",
        "hub_auth was removed: the hub now signs each request with its own key. Hosts use the hub key (auth type hub_key), so delete the [hub_auth] section",
      ),
    );
  });

  test("a node file with hub sections names each of them in a fixed order", () => {
    const raw = nodeFile({ state_dir: "/x", sudo: {}, cli_auth: {}, hosts: [], hub_auth: {}, user_auth: {} });
    expect(failure(raw)).toBe(
      list(
        "user_auth is not allowed in node mode",
        "hub_auth is not allowed in node mode",
        "hosts is not allowed in node mode",
        "cli_auth is not allowed in node mode",
        "sudo is not allowed in node mode",
        "state_dir is not allowed in node mode",
      ),
    );
  });

  test("unknown top-level keys come last", () => {
    expect(failure({ ...hub(), zeta: 1, alpha: 2, port: 0 })).toBe(
      list("port is invalid: 0", "unknown key zeta", "unknown key alpha"),
    );
  });

  test("problems of every section are listed in the order the sections are read", () => {
    const raw = {
      mode: "relay",
      port: 0,
      instance: { scope: "both", claude_bin: "claude", bogus: 1 },
      cli_auth: {},
      sudo: { issuer: "http://x.example.com" },
      authentik_blueprint: { folder: "rel", url: "http://x.example.com", token_file: "tok" },
      hosts: [{}],
      user_auth: { mode: "none" },
      extra: true,
    };
    expect(failure(raw)).toBe(
      list(
        'mode must be "hub" or "node"',
        "port is invalid: 0",
        "public_url is required",
        'instance.scope must be "system" or "user"',
        "instance.claude_bin must be an absolute path: claude",
        "unknown key instance.bogus",
        "cli_auth.oidc is required",
        "sudo.client_id is required",
        "sudo.client_secret_file is required",
        "sudo.issuer must be https (http is only accepted for localhost/127.0.0.1/::1)",
        "authentik_blueprint.folder must be an absolute path: rel",
        "authentik_blueprint.token_file must be an absolute path: tok",
        "authentik_blueprint.url must be https (http is only accepted for localhost/127.0.0.1/::1)",
        "hosts[0].id is required",
        "hosts[0].url is required",
        "hosts[0].ca_file is required",
        "hosts[0].auth is required",
        'user_auth.mode must be "oidc", "proxy-jwt" or "trusted-network" (got "none")',
        "unknown key extra",
      ),
    );
  });

  test("the whole result has these fields for a valid hub", () => {
    expect(parseConfig(hub(), io, linux)).toEqual({
      mode: "hub",
      name: os.hostname(),
      port: 8080,
      host: "0.0.0.0",
      publicUrl: "https://rc.example.com",
      roots: ["/root"],
      scope: "system",
      unitDir: "/etc/systemd/system",
      serviceUser: "root",
      serviceHome: "/root",
      servicePath: "/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      sshAuthSock: undefined,
      claudeBin: "/root/.local/bin/claude",
      claudeRcArgs: ["--spawn", "same-dir"],
      namePrefix: "",
      installSkill: true,
      installSshConfig: true,
      userAuth: {
        mode: "oidc",
        oidc: {
          issuer: "https://auth.example.com/o/rc/",
          clientId: "id",
          clientSecret: "x".repeat(40),
          allowInsecure: false,
        },
        sessionSecret: "x".repeat(40),
        sessionTtlHours: 12,
        roles: { claim: "clauderc_role", scope: "clauderc", defaultRole: "read", map: {} },
      },
      stateDir: "/var/lib/claude-rc-launcher",
      hosts: [],
    });
  });

  test("the whole result has these fields for a node", () => {
    expect(parseConfig(nodeFile(), io, linux)).toEqual({
      mode: "node",
      name: os.hostname(),
      port: 8080,
      host: "0.0.0.0",
      publicUrl: "",
      roots: ["/root"],
      scope: "system",
      unitDir: "/etc/systemd/system",
      serviceUser: "root",
      serviceHome: "/root",
      servicePath: "/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      sshAuthSock: undefined,
      claudeBin: "/root/.local/bin/claude",
      claudeRcArgs: ["--spawn", "same-dir"],
      namePrefix: "",
      installSkill: true,
      installSshConfig: true,
      node: {
        tls: { stateDir: "/var/lib/claude-rc-launcher", names: ["n.internal"] },
        auth: { hubKeys: [], secretHashes: [SHA] },
      },
      stateDir: "/var/lib/claude-rc-launcher",
      hosts: [],
    });
  });
});

describe("parseConfig: [instance]", () => {
  test("every key has a default under the Linux platform", () => {
    const config = parseConfig(hub({ instance: {} }), io, linux);
    expect(config).toMatchObject({
      scope: "system",
      serviceUser: "root",
      serviceHome: "/root",
      unitDir: "/etc/systemd/system",
      roots: ["/root"],
      claudeBin: "/root/.local/bin/claude",
      claudeRcArgs: ["--spawn", "same-dir"],
      namePrefix: "",
      installSkill: true,
      installSshConfig: true,
    });
    expect(config.sshAuthSock).toBeUndefined();
  });

  test("the home, the unit folder and the roots follow the service user and the scope", () => {
    const config = parseConfig(hub({ instance: { service_user: "bob", scope: "user" } }), io, linux);
    expect(config).toMatchObject({
      serviceHome: "/home/bob",
      unitDir: "/home/bob/.config/systemd/user",
      roots: ["/home/bob"],
      claudeBin: "/home/bob/.local/bin/claude",
      servicePath: "/home/bob/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    });
  });

  test("explicit keys beat the defaults", () => {
    const config = parseConfig(
      hub({
        instance: { service_home: "/srv/h", unit_dir: "/units", service_path: "/p", ssh_auth_sock: "/sock" },
      }),
      io,
      linux,
    );
    expect(config).toMatchObject({ serviceHome: "/srv/h", unitDir: "/units", servicePath: "/p", sshAuthSock: "/sock" });
    expect(config.roots).toEqual(["/srv/h"]);
  });

  test("each bad key has its own message", () => {
    expect(failure(hub({ instance: { scope: "both" } }))).toBe(list('instance.scope must be "system" or "user"'));
    expect(failure(hub({ instance: { service_home: "rel" } }))).toBe(
      list("instance.service_home must be an absolute path: rel"),
    );
    expect(failure(hub({ instance: { unit_dir: "rel" } }))).toBe(
      list("instance.unit_dir must be an absolute path: rel"),
    );
    expect(failure(hub({ instance: { roots: [] } }))).toBe(list("instance.roots must not be empty"));
    expect(failure(hub({ instance: { roots: ["rel"] } }))).toBe(
      list("instance.roots entry must be an absolute path: rel"),
    );
    expect(failure(hub({ instance: { name_prefix: 1 } }))).toBe(
      list("instance.name_prefix must be a non-empty string"),
    );
    expect(failure(hub({ instance: { service_user: "" } }))).toBe(
      list("instance.service_user must be a non-empty string"),
    );
    expect(failure(hub({ instance: "x" }))).toBe(list("instance must be a table"));
  });

  describe("a hub with local_node none", () => {
    const account = (name: string, home: string) => ({
      defaults: { ...LINUX_CONFIG_DEFAULTS, processAccount: () => ({ name, home }) },
    });
    const hubAccount = account("claude-rc-hub", "/var/lib/claude-rc-hub");

    test("has the layout of the account that runs the process", () => {
      const own = parseConfig(hub({ local_node: "none" }), io, hubAccount);
      expect(isHubOnly(own)).toBe(true);
      expect(own).toMatchObject({
        scope: "user",
        serviceUser: "claude-rc-hub",
        serviceHome: "/var/lib/claude-rc-hub",
        unitDir: "/var/lib/claude-rc-hub/.config/systemd/user",
      });
      const root = parseConfig(hub({ local_node: "none" }), io, account("root", "/root"));
      expect(root).toMatchObject({ scope: "system", serviceUser: "root", serviceHome: "/root" });
    });

    test("refuses an [instance] table", () => {
      expect(failure(hub({ local_node: "none", instance: { roots: ["/srv"] } }), hubAccount)).toBe(
        list('instance is not allowed when local_node = "none": the hub runs no sessions'),
      );
    });

    test("any other hub keeps the sessions on the hub", () => {
      expect(isHubOnly(parseConfig(hub(), io, linux))).toBe(false);
      expect(isHubOnly(parseConfig(hub({ local_node: "embedded" }), io, linux))).toBe(false);
      expect(failure(hub({ local_node: "off" }))).toBe(list('local_node must be "embedded" or "none"'));
    });

    test("[ssh] names the maintenance node", () => {
      const named = hub({ local_node: "none", ssh: { maintenance_node: "aihub" } });
      expect(parseConfig(named, io, hubAccount).sshMaintenanceNode).toBe("aihub");
      expect(parseConfig(hub(), io, linux)).not.toHaveProperty("sshMaintenanceNode");
      expect(parseConfig(hub({ ssh: { maintenance_node: "local" } }), io, linux).sshMaintenanceNode).toBe("local");
      expect(failure(hub({ local_node: "none", ssh: { maintenance_node: "local" } }), hubAccount)).toBe(
        list('ssh.maintenance_node cannot be "local" when local_node = "none"'),
      );
      expect(failure(hub({ ssh: { maintenance_node: "no such id!" } }))).toContain("ssh.maintenance_node must match");
      expect(failure(hub({ ssh: { bogus: 1 } }))).toContain("ssh.bogus");
    });

    test("a node file refuses both keys", () => {
      const text = failure(nodeFile({ local_node: "none", ssh: {} }));
      expect(text).toContain("local_node");
      expect(text).toContain("ssh");
    });
  });

  test("the Windows platform refuses the systemd keys and ignores them otherwise", () => {
    const raw = nodeFile({
      instance: { ssh_auth_sock: "/s", unit_dir: "/u", service_path: "/p", scope: "bogus" },
    });
    expect(failure(raw, windows)).toBe(
      list(
        "instance.scope is not supported on Windows",
        "instance.unit_dir is not supported on Windows",
        "instance.service_path is not supported on Windows",
        "instance.ssh_auth_sock is not supported on Windows",
      ),
    );
    const config = parseConfig(nodeFile(), io, windows);
    expect(config.scope).toBe("system");
    expect(config.sshAuthSock).toBeUndefined();
    expect(config.unitDir).toBe("");
    expect(config.servicePath).toBe("");
  });
});

describe("parseConfig: [user_auth]", () => {
  test("a hub needs it, and a value that is not a table counts as missing too", () => {
    expect(failure({ public_url: "https://x" })).toBe(list("user_auth is required"));
    expect(failure({ public_url: "https://x", user_auth: "text" })).toBe(
      list("user_auth must be a table", "user_auth is required"),
    );
  });

  test("the mode is required, and only oidc and proxy-jwt exist", () => {
    expect(failure({ public_url: "https://x", user_auth: {} })).toBe(list("user_auth.mode is required"));
    expect(failure({ public_url: "https://x", user_auth: { mode: "none" } })).toBe(
      list('user_auth.mode must be "oidc", "proxy-jwt" or "trusted-network" (got "none")'),
    );
  });

  test("an unknown mode skips the keys of both modes, and reports the others", () => {
    const user = { mode: "x", oidc: {}, session_secret_file: "s", proxy_jwt: {}, session_ttl_hours: 3, other: 1 };
    expect(failure({ public_url: "https://x", user_auth: user })).toBe(
      list(
        'user_auth.mode must be "oidc", "proxy-jwt" or "trusted-network" (got "x")',
        "unknown key user_auth.session_ttl_hours",
        "unknown key user_auth.other",
      ),
    );
  });

  test("oidc mode: the fields, the defaults and the allowed users", () => {
    const config = parseConfig(
      hub({
        user_auth: oidcAuth({
          allowed_users: ["kir"],
          session_ttl_hours: 5,
          oidc: { ...oidcAuth().oidc, allow_insecure: true },
        }),
      }),
      io,
      linux,
    );
    expect(config.userAuth).toEqual({
      mode: "oidc",
      oidc: {
        issuer: "https://auth.example.com/o/rc/",
        clientId: "id",
        clientSecret: "x".repeat(40),
        allowInsecure: true,
      },
      sessionSecret: "x".repeat(40),
      sessionTtlHours: 5,
      roles: { claim: "clauderc_role", scope: "clauderc", defaultRole: "read", map: {} },
      allowedUsers: ["kir"],
    });
  });

  test("oidc mode: every missing key is named, in order", () => {
    expect(failure({ public_url: "https://x", user_auth: { mode: "oidc" } })).toBe(
      list('user_auth.oidc is required when user_auth.mode = "oidc"', "user_auth.session_secret_file is required"),
    );
    expect(failure({ public_url: "https://x", user_auth: { mode: "oidc", oidc: {} } })).toBe(
      list(
        "user_auth.oidc.issuer is required",
        "user_auth.oidc.client_id is required",
        "user_auth.oidc.client_secret_file is required",
        "user_auth.session_secret_file is required",
      ),
    );
  });

  test("oidc mode: the issuer must be https, with the insecure hint", () => {
    expect(
      failure(hub({ user_auth: oidcAuth({ oidc: { ...oidcAuth().oidc, issuer: "http://a.example.com" } }) })),
    ).toBe(
      list(
        "user_auth.oidc.issuer must be https (http is only accepted for localhost/127.0.0.1/::1, or when user_auth.oidc.allow_insecure = true is set; insecure: ID tokens are not signature-verified, so a network attacker can forge logins)",
      ),
    );
    expect(failure(hub({ user_auth: oidcAuth({ oidc: { ...oidcAuth().oidc, issuer: "not a url" } }) }))).toBe(
      list("user_auth.oidc.issuer is not a valid URL: not a url"),
    );
  });

  test("oidc mode: the session secret needs 32 characters", () => {
    const short: ConfigIo = { readFile: (file) => (file === "session.secret" ? "x".repeat(31) : "x".repeat(40)) };
    expect(() => parseConfig(hub(), short, linux)).toThrow(
      PREFIX + "user_auth.session_secret_file must contain at least 32 characters",
    );
    const exact: ConfigIo = { readFile: (file) => (file === "session.secret" ? "x".repeat(32) : "x".repeat(40)) };
    expect(parseConfig(hub(), exact, linux).userAuth).toMatchObject({ sessionSecret: "x".repeat(32) });
  });

  test("oidc mode: a file that cannot be read is named", () => {
    const broken: ConfigIo = {
      readFile: (file) => {
        if (file === "oidc.secret") throw new Error("not found");
        return "x".repeat(40);
      },
    };
    expect(() => parseConfig(hub(), broken, linux)).toThrow(PREFIX + "user_auth.oidc.client_secret_file: not found");
  });

  test("oidc mode refuses proxy_jwt", () => {
    expect(failure(hub({ user_auth: oidcAuth({ proxy_jwt: {} }) }))).toBe(
      list('user_auth.proxy_jwt is not allowed when user_auth.mode = "oidc"'),
    );
  });

  test("trusted-network mode: the default peers are this machine and the Tailscale network", () => {
    const config = parseConfig(hub({ user_auth: { mode: "trusted-network" } }), io, linux);
    expect(config.userAuth).toEqual({
      mode: "trusted-network",
      trustedPeers: ["127.0.0.0/8", "::1", "100.64.0.0/10", "fd7a:115c:a1e0::/48"],
    });
  });

  test("trusted-network mode: private and unique local peers are accepted", () => {
    const peers = ["192.168.1.0/24", "10.0.0.5", "172.20.0.0/16", "fd00::/8", "100.101.102.103"];
    const config = parseConfig(hub({ user_auth: { mode: "trusted-network", trusted_peers: peers } }), io, linux);
    expect(config.userAuth).toEqual({ mode: "trusted-network", trustedPeers: peers });
  });

  test("trusted-network mode: a public or too wide peer is refused", () => {
    const why =
      "is not a loopback, private, Tailscale (100.64.0.0/10) or unique local (fc00::/7) range: a hub without login must not be open to the internet";
    const user = { mode: "trusted-network", trusted_peers: ["0.0.0.0/0", "8.8.8.8", "10.0.0.0/7", "::/0", "nope"] };
    expect(failure(hub({ user_auth: user }))).toBe(
      list(
        `user_auth.trusted_peers entry 0.0.0.0/0 ${why}`,
        `user_auth.trusted_peers entry 8.8.8.8 ${why}`,
        `user_auth.trusted_peers entry 10.0.0.0/7 ${why}`,
        `user_auth.trusted_peers entry ::/0 ${why}`,
        "user_auth.trusted_peers entry is not an IP address or CIDR: nope",
      ),
    );
    expect(failure(hub({ user_auth: { mode: "trusted-network", trusted_peers: [] } }))).toBe(
      list("user_auth.trusted_peers must not be empty"),
    );
  });

  test("trusted-network mode: a CLI login table is refused", () => {
    const cliAuth = {
      oidc: { issuer: "https://auth.example.com/", client_id: "cli", jwks_url: "https://auth.example.com/jwks" },
    };
    expect(failure(hub({ user_auth: { mode: "trusted-network" }, cli_auth: cliAuth }))).toBe(
      list(
        'cli_auth is not allowed when user_auth.mode = "trusted-network": the CLI passes the same trusted network check as the browser',
      ),
    );
  });

  test("trusted-network mode: the keys of the login modes are refused", () => {
    const user = {
      mode: "trusted-network",
      allowed_users: ["kir"],
      default_role: "admin",
      session_secret_file: "s",
      oidc: {},
    };
    expect(failure(hub({ user_auth: user }))).toBe(
      list(
        'user_auth.allowed_users is not allowed when user_auth.mode = "trusted-network"',
        'user_auth.default_role is not allowed when user_auth.mode = "trusted-network"',
        'user_auth.session_secret_file is not allowed when user_auth.mode = "trusted-network"',
        'user_auth.oidc is not allowed when user_auth.mode = "trusted-network"',
      ),
    );
  });

  test("proxy-jwt mode: the fields and the defaults", () => {
    const config = parseConfig(hub({ user_auth: proxyAuth() }), io, linux);
    expect(config.userAuth).toEqual({
      mode: "proxy-jwt",
      header: "X-Auth-Jwt",
      jwksUrl: "https://auth.example.com/jwks/",
      issuer: "https://auth.example.com/",
      audience: "rc",
      trustedPeers: [],
      roles: { claim: "clauderc_role", scope: "clauderc", defaultRole: "read", map: {} },
    });
  });

  test("proxy-jwt mode: the optional keys", () => {
    const user = {
      ...proxyAuth({ trusted_peers: ["10.0.0.1", "10.1.0.0/16", "::1"], logout_url: "https://auth.example.com/out" }),
      allowed_users: ["kir"],
    };
    expect(parseConfig(hub({ user_auth: user }), io, linux).userAuth).toEqual({
      mode: "proxy-jwt",
      header: "X-Auth-Jwt",
      jwksUrl: "https://auth.example.com/jwks/",
      issuer: "https://auth.example.com/",
      audience: "rc",
      trustedPeers: ["10.0.0.1", "10.1.0.0/16", "::1"],
      roles: { claim: "clauderc_role", scope: "clauderc", defaultRole: "read", map: {} },
      logoutUrl: "https://auth.example.com/out",
      allowedUsers: ["kir"],
    });
  });

  test("proxy-jwt mode: every missing key is named, in order", () => {
    expect(failure({ public_url: "https://x", user_auth: { mode: "proxy-jwt" } })).toBe(
      list('user_auth.proxy_jwt is required when user_auth.mode = "proxy-jwt"'),
    );
    expect(failure({ public_url: "https://x", user_auth: { mode: "proxy-jwt", proxy_jwt: {} } })).toBe(
      list(
        "user_auth.proxy_jwt.header is required",
        "user_auth.proxy_jwt.jwks_url is required",
        "user_auth.proxy_jwt.issuer is required",
        "user_auth.proxy_jwt.audience is required",
      ),
    );
  });

  test("proxy-jwt mode: the header, the jwks url and the peers are checked", () => {
    expect(failure(hub({ user_auth: proxyAuth({ header: "bad header" }) }))).toBe(
      list("user_auth.proxy_jwt.header must be a valid HTTP header name"),
    );
    expect(failure(hub({ user_auth: proxyAuth({ jwks_url: "http://a.example.com/j" }) }))).toBe(
      list("user_auth.proxy_jwt.jwks_url must be https (http is only accepted for localhost/127.0.0.1/::1)"),
    );
    expect(failure(hub({ user_auth: proxyAuth({ trusted_peers: ["10.0.0.1", "nope", "10.0.0.0/99"] }) }))).toBe(
      list(
        "user_auth.proxy_jwt.trusted_peers entry is not an IP address or CIDR: nope",
        "user_auth.proxy_jwt.trusted_peers entry is not an IP address or CIDR: 10.0.0.0/99",
      ),
    );
  });

  test("proxy-jwt mode refuses the oidc keys, each named in order", () => {
    const user = { ...proxyAuth(), oidc: {}, session_secret_file: "s", session_ttl_hours: 2 };
    expect(failure(hub({ user_auth: user }))).toBe(
      list(
        'user_auth.oidc is not allowed when user_auth.mode = "proxy-jwt"',
        'user_auth.session_secret_file is not allowed when user_auth.mode = "proxy-jwt"',
        'user_auth.session_ttl_hours is not allowed when user_auth.mode = "proxy-jwt"',
      ),
    );
  });

  test("allowed_users must not be empty, in both modes", () => {
    expect(failure(hub({ user_auth: oidcAuth({ allowed_users: [] }) }))).toBe(
      list("user_auth.allowed_users must not be empty"),
    );
    expect(failure(hub({ user_auth: { ...proxyAuth(), allowed_users: "kir" } }))).toBe(
      list("user_auth.allowed_users must be an array of non-empty strings"),
    );
  });

  test("the roles: defaults, claim, scope, map and the messages", () => {
    const roles = (record: Record<string, unknown>) =>
      (parseConfig(hub({ user_auth: oidcAuth(record) }), io, linux).userAuth as { roles: unknown }).roles;
    expect(roles({ role_claim: "groups" })).toEqual({
      claim: "groups",
      scope: "clauderc",
      defaultRole: "read",
      map: {},
    });
    expect(roles({ role_scope: "extra" })).toEqual({
      claim: "clauderc_role",
      scope: "extra",
      defaultRole: "read",
      map: {},
    });
    expect(roles({ role_scope: "" })).toEqual({
      claim: "clauderc_role",
      scope: undefined,
      defaultRole: "read",
      map: {},
    });
    expect(roles({ default_role: "write", role_map: { ops: "admin", off: "none", all: "read" } })).toEqual({
      claim: "clauderc_role",
      scope: "clauderc",
      defaultRole: "write",
      map: { ops: "admin", off: "none", all: "read" },
    });
    expect(roles({ run_as_claim: "clauderc_run_as" })).toEqual({
      claim: "clauderc_role",
      scope: "clauderc",
      defaultRole: "read",
      map: {},
      runAsClaim: "clauderc_run_as",
    });
    const bad = (record: Record<string, unknown>) => failure(hub({ user_auth: oidcAuth(record) }));
    expect(bad({ run_as_claim: 5 })).toBe(list("user_auth.run_as_claim must be a non-empty string"));
    expect(bad({ default_role: "none" })).toBe(
      list('user_auth.default_role must be "read", "write" or "admin" (got "none")'),
    );
    expect(bad({ role_scope: 5 })).toBe(list("user_auth.role_scope must be a string"));
    expect(bad({ role_claim: "" })).toBe(list("user_auth.role_claim must be a non-empty string"));
    expect(bad({ role_map: { guest: "root", ok: "read", other: "x" } })).toBe(
      list(
        'user_auth.role_map.guest must be "read", "write", "admin" or "none" (got "root")',
        'user_auth.role_map.other must be "read", "write", "admin" or "none" (got "x")',
      ),
    );
    expect(bad({ role_map: { guest: 3 } })).toBe(list("user_auth.role_map.guest must be a non-empty string"));
    expect(bad({ role_map: "x" })).toBe(list("user_auth.role_map must be a table"));
  });

  test("the session lifetime is a whole number of hours, at least 1", () => {
    const ttl = (value: unknown) =>
      (
        parseConfig(hub({ user_auth: oidcAuth({ session_ttl_hours: value }) }), io, linux).userAuth as {
          sessionTtlHours: number;
        }
      ).sessionTtlHours;
    expect(ttl(1)).toBe(1);
    expect(ttl(48)).toBe(48);
    const message = "user_auth.session_ttl_hours must be a whole number of hours, at least 1";
    for (const value of [0, -1, 2.5, "3", true])
      expect(failure(hub({ user_auth: oidcAuth({ session_ttl_hours: value }) }))).toBe(list(message));
  });
});

describe("parseConfig: [cli_auth], [sudo] and [authentik_blueprint]", () => {
  const cliOidc = (record: Record<string, unknown> = {}) => ({
    issuer: "https://auth.example.com/cli/",
    client_id: "cli",
    jwks_url: "https://auth.example.com/cli/jwks/",
    ...record,
  });

  test("cli_auth: the messages, in order", () => {
    expect(failure(hub({ cli_auth: "x" }))).toBe(list("cli_auth must be a table"));
    expect(failure(hub({ cli_auth: {} }))).toBe(list("cli_auth.oidc is required"));
    expect(failure(hub({ cli_auth: { oidc: {} } }))).toBe(
      list(
        "cli_auth.oidc.issuer is required",
        "cli_auth.oidc.client_id is required",
        "cli_auth.oidc.jwks_url is required",
      ),
    );
    expect(
      failure(
        hub({ cli_auth: { oidc: cliOidc({ issuer: "http://a.example.com/", jwks_url: "http://a.example.com/j" }) } }),
      ),
    ).toBe(
      list(
        "cli_auth.oidc.issuer must be https (http is only accepted for localhost/127.0.0.1/::1, or when cli_auth.oidc.allow_insecure = true is set)",
        "cli_auth.oidc.jwks_url must be https (http is only accepted for localhost/127.0.0.1/::1)",
      ),
    );
    expect(failure(hub({ cli_auth: { oidc: cliOidc({ allow_insecure: "yes" }) } }))).toBe(
      list("cli_auth.oidc.allow_insecure must be true or false"),
    );
  });

  test("cli_auth: insecure issuers need the flag, and jwks_url never does", () => {
    const issuer = "http://a.example.com/";
    expect(
      parseConfig(hub({ cli_auth: { oidc: cliOidc({ issuer, allow_insecure: true }) } }), io, linux).cliAuth,
    ).toEqual({
      issuer,
      clientId: "cli",
      jwksUrl: "https://auth.example.com/cli/jwks/",
    });
    expect(
      failure(
        hub({ cli_auth: { oidc: cliOidc({ issuer, jwks_url: "http://a.example.com/j", allow_insecure: true }) } }),
      ),
    ).toBe(list("cli_auth.oidc.jwks_url must be https (http is only accepted for localhost/127.0.0.1/::1)"));
  });

  test("sudo: the messages, in order", () => {
    expect(failure(hub({ sudo: "x" }))).toBe(list("sudo must be a table"));
    expect(failure(hub({ sudo: {} }))).toBe(
      list("sudo.issuer is required", "sudo.client_id is required", "sudo.client_secret_file is required"),
    );
    expect(failure(hub({ sudo: { issuer: "ftp://a", client_id: "c", client_secret_file: "s", extra: 1 } }))).toBe(
      list("sudo.issuer must be https (http is only accepted for localhost/127.0.0.1/::1)", "unknown key sudo.extra"),
    );
    expect(failure(hub({ sudo: { issuer: "nope", client_id: "c", client_secret_file: "s" } }))).toBe(
      list("sudo.issuer is not a valid URL: nope"),
    );
  });

  test("sudo: a localhost issuer over http is accepted", () => {
    const sudo = { issuer: "http://localhost:9000/", client_id: "c", client_secret_file: "s" };
    expect(parseConfig(hub({ sudo }), io, linux).sudo).toEqual({
      issuer: "http://localhost:9000/",
      clientId: "c",
      clientSecret: "x".repeat(40),
    });
  });

  test("authentik_blueprint: the messages, in order", () => {
    expect(failure(hub({ authentik_blueprint: "x" }))).toBe(list("authentik_blueprint must be a table"));
    expect(failure(hub({ authentik_blueprint: {} }))).toBe(
      list(
        "authentik_blueprint.folder is required",
        "authentik_blueprint.url is required",
        "authentik_blueprint.token_file is required",
      ),
    );
    expect(failure(hub({ authentik_blueprint: { folder: "a", url: "http://x.example.com", token_file: "b" } }))).toBe(
      list(
        "authentik_blueprint.folder must be an absolute path: a",
        "authentik_blueprint.token_file must be an absolute path: b",
        "authentik_blueprint.url must be https (http is only accepted for localhost/127.0.0.1/::1)",
      ),
    );
  });

  test("authentik_blueprint: Windows paths count as absolute", () => {
    const record = { folder: "C:\\authentik", url: "https://a.example.com", token_file: "D:\\t.token" };
    expect(parseConfig(nodeFile({ authentik_blueprint: record }), io, linux).authentik).toEqual({
      folder: "C:\\authentik",
      url: "https://a.example.com",
      tokenFile: "D:\\t.token",
    });
  });
});

describe("parseConfig: [[hosts]]", () => {
  const host = (record: Record<string, unknown> = {}) => ({
    id: "nas",
    url: "https://10.0.0.5:8443",
    ca_file: "nas.pem",
    auth: { type: "secret", secret_file: "nas.secret" },
    ...record,
  });
  let pem = "";

  beforeAll(async () => {
    pem = (await ensureNodeCert({ dir: mkdtempSync(path.join(os.tmpdir(), "rc-sections-")), names: ["nas.internal"] }))
      .certPem;
    files["nas.pem"] = pem;
    files["nas.secret"] = "s".repeat(64);
    files["junk.pem"] = "not a certificate";
  });

  const hosts = (...items: unknown[]) => hub({ hosts: items });

  test("a valid host is read in full, and the optional server name is left out when absent", () => {
    expect(parseConfig(hosts(host()), io, linux).hosts).toEqual([
      {
        id: "nas",
        name: "nas",
        url: "https://10.0.0.5:8443",
        ca: pem,
        auth: { type: "secret", secret: "s".repeat(64) },
      },
    ]);
    expect(
      parseConfig(hosts(host({ name: "NAS", server_name: "nas.internal", auth: { type: "hub_key" } })), io, linux)
        .hosts,
    ).toEqual([
      {
        id: "nas",
        name: "NAS",
        url: "https://10.0.0.5:8443",
        ca: pem,
        serverName: "nas.internal",
        auth: { type: "hub_key" },
      },
    ]);
  });

  test("a host with a problem is dropped, and the good ones stay in order", () => {
    const config = failure(hosts(host({ id: "one" }), host({ id: "Bad" }), host({ id: "two" })));
    expect(config).toBe(list(`hosts[1].id must match ${/^[a-z0-9][a-z0-9-]{0,31}$/.source}`));
    expect(
      parseConfig(hosts(host({ id: "one" }), host({ id: "two" })), io, linux).hosts.map((entry) => entry.id),
    ).toEqual(["one", "two"]);
  });

  test("[[hosts]] must be an array of tables", () => {
    expect(failure(hub({ hosts: "x" }))).toBe(list("hosts must be an array of tables"));
    expect(failure(hub({ hosts: [1] }))).toBe(list("hosts must be an array of tables"));
  });

  test("the id: required, reserved, well formed and unique", () => {
    expect(failure(hosts(host({ id: undefined })))).toBe(list("hosts[0].id is required"));
    expect(failure(hosts(host({ id: "local" })))).toBe(list('hosts[0].id: "local" is reserved for this host'));
    expect(failure(hosts(host({ id: "Bad_ID" })))).toBe(list("hosts[0].id must match ^[a-z0-9][a-z0-9-]{0,31}$"));
    expect(failure(hosts(host(), host({ id: "other" }), host()))).toBe(list("hosts[2].id: duplicate host id nas"));
  });

  test("the name falls back to the id, then to an empty text", () => {
    expect(parseConfig(hosts(host({ name: undefined })), io, linux).hosts[0].name).toBe("nas");
    expect(failure(hosts(host({ id: undefined, name: undefined })))).toBe(list("hosts[0].id is required"));
  });

  test("the url: required, valid and an https origin", () => {
    expect(failure(hosts(host({ url: undefined })))).toBe(list("hosts[0].url is required"));
    expect(failure(hosts(host({ url: "nope" })))).toBe(list("hosts[0].url is not a valid URL: nope"));
    expect(failure(hosts(host({ url: "http://10.0.0.5:8443" })))).toBe(
      list("hosts[0].url must be an https:// origin without a path (e.g. https://10.0.0.5:8443)"),
    );
  });

  test("the certificate: required, readable and a PEM", () => {
    expect(failure(hosts(host({ ca_file: undefined })))).toBe(list("hosts[0].ca_file is required"));
    expect(failure(hosts(host({ ca_file: "junk.pem" })))).toBe(
      list("hosts[0].ca_file is not a valid PEM certificate (copy the node's node-cert.pem)"),
    );
  });

  test("the auth table and its types", () => {
    expect(failure(hosts(host({ auth: undefined })))).toBe(list("hosts[0].auth is required"));
    expect(failure(hosts(host({ auth: {} })))).toBe(list("hosts[0].auth.type is required"));
    expect(failure(hosts(host({ auth: { type: "token", secret_file: "x" } })))).toBe(
      list('hosts[0].auth.type must be "hub_key" or "secret"'),
    );
    expect(failure(hosts(host({ auth: { type: "oidc", secret_file: "x" } })))).toBe(
      list('hosts[0].auth.type = "oidc" was replaced by "hub_key" (the hub signs each request with its own key)'),
    );
    expect(failure(hosts(host({ auth: { type: "hub_key", secret_file: "x" } })))).toBe(
      list('hosts[0].auth.secret_file is only for type = "secret"'),
    );
    expect(failure(hosts(host({ auth: { type: "secret" } })))).toBe(list("hosts[0].auth.secret_file is required"));
    expect(failure(hosts(host({ auth: { type: "hub_key", other: 1 } })))).toBe(list("unknown key hosts[0].auth.other"));
  });

  test("a secret_file without a type is an unknown key, because no type reads it", () => {
    expect(failure(hosts(host({ auth: { secret_file: "x" } })))).toBe(
      list("hosts[0].auth.type is required", "unknown key hosts[0].auth.secret_file"),
    );
  });

  test("a key that is not known is named", () => {
    expect(failure(hosts(host({ bogus: 1 })))).toBe(list("unknown key hosts[0].bogus"));
  });

  test("the problems of a host come in the order the keys are read", () => {
    expect(failure(hosts({ url: "http://x", ca_file: "junk.pem", auth: { type: "token" }, extra: 1 }))).toBe(
      list(
        "hosts[0].id is required",
        "hosts[0].url must be an https:// origin without a path (e.g. https://10.0.0.5:8443)",
        "hosts[0].ca_file is not a valid PEM certificate (copy the node's node-cert.pem)",
        'hosts[0].auth.type must be "hub_key" or "secret"',
        "unknown key hosts[0].extra",
      ),
    );
  });

  test("a secret file that cannot be read is named", () => {
    const broken: ConfigIo = {
      readFile: (file) => {
        if (file === "nas.secret") throw new Error("must not be accessible by group or others");
        return files[file] ?? "x".repeat(40);
      },
    };
    expect(() => parseConfig(hosts(host()), broken, linux)).toThrow(
      PREFIX + "hosts[0].auth.secret_file: must not be accessible by group or others",
    );
  });
});

describe("hostUrlProblem", () => {
  test("accepts an https origin", () => {
    for (const url of ["https://10.0.0.5:8443", "https://10.0.0.5:8443/", "https://host.example.com"])
      expect(hostUrlProblem(url)).toBeUndefined();
  });

  test("rejects a text that is not a URL", () => {
    expect(hostUrlProblem("nope")).toBe("is not a valid URL: nope");
    expect(hostUrlProblem("")).toBe("is not a valid URL: ");
  });

  test("rejects everything else with one message", () => {
    const message = "must be an https:// origin without a path (e.g. https://10.0.0.5:8443)";
    for (const url of [
      "http://10.0.0.5:8443",
      "https://10.0.0.5:8443/api",
      "https://10.0.0.5:8443/?a=1",
      "https://10.0.0.5:8443/#x",
      "https://user@10.0.0.5:8443",
      "https://user:pw@10.0.0.5:8443",
      "ftp://10.0.0.5",
    ])
      expect(hostUrlProblem(url)).toBe(message);
  });
});
