import { describe, expect, test } from "bun:test";
import { ConfigError, parseConfig } from "../../src/config/parse";
import type { ConfigIo } from "../../src/config/parse";
import { LINUX_CONFIG_DEFAULTS } from "../../src/platform/linux/config";
import { WINDOWS_CONFIG_DEFAULTS } from "../../src/platform/windows/config";
import { defined } from "../support";

// These tests pin the `[tls]` and `[node_auth]` sections of a node file, message by message.

const io: ConfigIo = { readFile: () => "x".repeat(40) };
const linux = { defaults: LINUX_CONFIG_DEFAULTS };
const PREFIX = "Invalid configuration: ";
const SHA = "a".repeat(64);
const KEY_ONE = Buffer.alloc(32, 1).toString("base64url");
const KEY_TWO = Buffer.alloc(32, 2).toString("base64url");

const nodeFile = (record: Record<string, unknown> = {}) => ({
  mode: "node",
  tls: { names: ["n.internal"] },
  node_auth: { secret: [{ sha256: SHA }] },
  ...record,
});

const failure = (raw: unknown): string => {
  try {
    parseConfig(raw, io, linux);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }

  throw new Error("no throw");
};

const list = (...items: string[]) => PREFIX + items.join("; ");

describe("node file: [tls]", () => {
  test("names and the state folder are read, and the state folder has a default", () => {
    expect(defined(parseConfig(nodeFile(), io, linux).node).tls).toEqual({
      stateDir: "/var/lib/claude-rc-launcher",
      names: ["n.internal"],
    });
    const raw = nodeFile({ tls: { state_dir: "/srv/rc", names: ["a", "10.0.0.1"] } });
    expect(defined(parseConfig(raw, io, linux).node).tls).toEqual({ stateDir: "/srv/rc", names: ["a", "10.0.0.1"] });
  });

  test("the default state folder is the one of the platform", () => {
    const config = parseConfig(nodeFile(), io, { defaults: WINDOWS_CONFIG_DEFAULTS });
    expect(defined(config.node).tls.stateDir).toBe(WINDOWS_CONFIG_DEFAULTS.stateDir);
  });

  test("a missing table, and the node_auth problems after it", () => {
    expect(failure({ mode: "node" })).toBe(
      list(
        "tls is required in node mode",
        "node_auth is required in node mode (at least one of node_auth.hub_key or node_auth.secret)",
      ),
    );
    expect(failure(nodeFile({ tls: "x" }))).toBe(list("tls must be a table", "tls is required in node mode"));
  });

  test("the names are required, and each way to get them wrong has a message", () => {
    expect(failure(nodeFile({ tls: {} }))).toBe(list("tls.names is required (certificate SANs, at least one)"));
    expect(failure(nodeFile({ tls: { names: [] } }))).toBe(list("tls.names must not be empty"));
    expect(failure(nodeFile({ tls: { names: "a" } }))).toBe(list("tls.names must be an array of non-empty strings"));
    expect(failure(nodeFile({ tls: { names: ["a", ""] } }))).toBe(
      list("tls.names must be an array of non-empty strings"),
    );
  });

  test("a relative state folder and an unknown key are problems", () => {
    expect(failure(nodeFile({ tls: { names: ["a"], state_dir: "rel" } }))).toBe(
      list("tls.state_dir must be an absolute path: rel"),
    );
    expect(failure(nodeFile({ tls: { names: ["a"], extra: 1 } }))).toBe(list("unknown key tls.extra"));
  });

  test("the problems of [tls] come before the problems of [node_auth]", () => {
    expect(failure(nodeFile({ tls: { state_dir: "rel" }, node_auth: {} }))).toBe(
      list(
        "tls.state_dir must be an absolute path: rel",
        "tls.names is required (certificate SANs, at least one)",
        "node_auth needs at least one of node_auth.hub_key or node_auth.secret",
      ),
    );
  });
});

describe("node file: [node_auth]", () => {
  test("hub keys and secret hashes keep the order of the file", () => {
    const raw = nodeFile({
      node_auth: {
        hub_key: [{ public_key: KEY_TWO }, { public_key: KEY_ONE }],
        secret: [{ sha256: "b".repeat(64) }, { sha256: "c".repeat(64) }],
      },
    });
    expect(defined(parseConfig(raw, io, linux).node).auth).toEqual({
      hubKeys: [KEY_TWO, KEY_ONE],
      secretHashes: ["b".repeat(64), "c".repeat(64)],
    });
  });

  test("one method is enough, and no method is a problem", () => {
    const keyOnly = nodeFile({ node_auth: { hub_key: [{ public_key: KEY_ONE }] } });
    expect(defined(parseConfig(keyOnly, io, linux).node).auth).toEqual({ hubKeys: [KEY_ONE], secretHashes: [] });
    expect(defined(parseConfig(nodeFile(), io, linux).node).auth).toEqual({ hubKeys: [], secretHashes: [SHA] });
    expect(failure(nodeFile({ node_auth: {} }))).toBe(
      list("node_auth needs at least one of node_auth.hub_key or node_auth.secret"),
    );
    expect(failure(nodeFile({ node_auth: "x" }))).toBe(
      list(
        "node_auth must be a table",
        "node_auth is required in node mode (at least one of node_auth.hub_key or node_auth.secret)",
      ),
    );
  });

  test("an empty list of rows counts as a method, and gives no method", () => {
    expect(defined(parseConfig(nodeFile({ node_auth: { secret: [] } }), io, linux).node).auth).toEqual({
      hubKeys: [],
      secretHashes: [],
    });
  });

  test("node_auth.oidc was removed and points to hub_key", () => {
    const message = "node_auth.oidc was removed; list the hub's public key under [[node_auth.hub_key]] instead";
    expect(failure(nodeFile({ node_auth: { oidc: {} } }))).toBe(list(message));
    expect(failure(nodeFile({ node_auth: { oidc: {}, secret: [{ sha256: SHA }] } }))).toBe(list(message));
  });

  test("hub key rows: required, 32 bytes of base64url, no unknown key", () => {
    const keys = (...rows: Record<string, unknown>[]) => nodeFile({ node_auth: { hub_key: rows } });
    const wrong = "must be base64url of exactly 32 bytes (the public key the hub prints)";
    expect(failure(keys({}))).toBe(list("node_auth.hub_key[0].public_key is required"));
    expect(failure(keys({ public_key: KEY_ONE }, { public_key: "AAAA" }))).toBe(
      list(`node_auth.hub_key[1].public_key ${wrong}`),
    );
    expect(failure(keys({ public_key: "not base64url!" }))).toBe(list(`node_auth.hub_key[0].public_key ${wrong}`));
    expect(failure(keys({ public_key: `${KEY_ONE}=` }))).toBe(list(`node_auth.hub_key[0].public_key ${wrong}`));
    expect(failure(keys({ public_key: KEY_ONE, extra: 1 }))).toBe(list("unknown key node_auth.hub_key[0].extra"));
    expect(failure(nodeFile({ node_auth: { hub_key: "x" } }))).toBe(
      list("node_auth.hub_key must be an array of tables"),
    );
  });

  test("secret rows: required, 64 lowercase hex characters, no unknown key", () => {
    const secrets = (...rows: Record<string, unknown>[]) => nodeFile({ node_auth: { secret: rows } });
    const wrong = "must be 64 lowercase hex characters (the sha256 printed by gen-secret)";
    expect(failure(secrets({}))).toBe(list("node_auth.secret[0].sha256 is required"));
    expect(failure(secrets({ sha256: "xyz" }))).toBe(list(`node_auth.secret[0].sha256 ${wrong}`));
    expect(failure(secrets({ sha256: "A".repeat(64) }))).toBe(list(`node_auth.secret[0].sha256 ${wrong}`));
    expect(failure(secrets({ sha256: "a".repeat(65) }))).toBe(list(`node_auth.secret[0].sha256 ${wrong}`));
    expect(failure(secrets({ sha256: SHA }, { sha256: "g".repeat(64) }))).toBe(
      list(`node_auth.secret[1].sha256 ${wrong}`),
    );
    expect(failure(secrets({ sha256: SHA, extra: 1 }))).toBe(list("unknown key node_auth.secret[0].extra"));
  });

  test("the hub key problems come before the secret problems, then the unknown keys", () => {
    const raw = nodeFile({
      node_auth: { extra: 1, secret: [{ sha256: "x" }], hub_key: [{ public_key: "y" }] },
    });
    expect(failure(raw)).toBe(
      list(
        "node_auth.hub_key[0].public_key must be base64url of exactly 32 bytes (the public key the hub prints)",
        "node_auth.secret[0].sha256 must be 64 lowercase hex characters (the sha256 printed by gen-secret)",
        "unknown key node_auth.extra",
      ),
    );
  });
});
