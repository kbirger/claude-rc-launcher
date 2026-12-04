import type { ConfigDefaults, NodeConfig } from "./parse";
import type { Tbl } from "./Tbl";

const HEX64 = /^[0-9a-f]{64}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const HUB_KEY_BYTES = 32;

const NO_METHOD = "node_auth needs at least one of node_auth.hub_key or node_auth.secret";

/** How to read one list of rows, such as `[[node_auth.hub_key]]`: the field of each row and what a good value is. */
interface RowValues {
  readonly list: string;
  readonly field: string;
  readonly isValid: (value: string) => boolean;
  readonly message: string;
}

const HUB_KEYS: RowValues = {
  list: "hub_key",
  field: "public_key",
  isValid: (value) => BASE64URL_RE.test(value) && Buffer.from(value, "base64url").length === HUB_KEY_BYTES,
  message: "must be base64url of exactly 32 bytes (the public key the hub prints)",
};

const SECRET_HASHES: RowValues = {
  list: "secret",
  field: "sha256",
  isValid: (value) => HEX64.test(value),
  message: "must be 64 lowercase hex characters (the sha256 printed by gen-secret)",
};

/** The valid values of one list of rows, in file order. A bad value is a problem and is left out. */
function readRowValues(table: Tbl, rows: RowValues): string[] {
  const values: string[] = [];

  for (const row of table.tables(rows.list) ?? []) {
    const value = row.str(rows.field, { req: true });

    if (value !== undefined) {
      if (rows.isValid(value)) values.push(value);
      else row.problems.push(`${row.path(rows.field)} ${rows.message}`);
    }

    row.finish();
  }

  return values;
}

/** The `[tls]` table. Without usable names there is no node, so this returns undefined. */
function readTls(tbl: Tbl, defaults: ConfigDefaults): NodeConfig["tls"] | undefined {
  const table = tbl.table("tls");

  if (!table) {
    tbl.problems.push("tls is required in node mode");
    return undefined;
  }

  const stateDir = table.absStr("state_dir") ?? defaults.stateDir;
  const names = table.strs("names", { nonEmpty: true });
  if (!table.has("names")) tbl.problems.push("tls.names is required (certificate SANs, at least one)");
  table.finish();
  return names ? { stateDir, names } : undefined;
}

/** The `[node_auth]` table: the hub keys and the secret hashes that a caller can use. */
function readNodeAuth(tbl: Tbl): NodeConfig["auth"] {
  const table = tbl.table("node_auth");

  if (!table) {
    tbl.problems.push(`node_auth is required in node mode (at least one of node_auth.hub_key or node_auth.secret)`);
    return { hubKeys: [], secretHashes: [] };
  }

  if (table.has("oidc")) {
    tbl.problems.push("node_auth.oidc was removed; list the hub's public key under [[node_auth.hub_key]] instead");
    table.skip("oidc");
  }

  const hubKeys = readRowValues(table, HUB_KEYS);
  const secretHashes = readRowValues(table, SECRET_HASHES);
  if (!table.has("hub_key") && !table.has("secret") && !table.has("oidc")) tbl.problems.push(NO_METHOD);
  table.finish();
  return { hubKeys, secretHashes };
}

/** The `[tls]` and `[node_auth]` tables of a node file. Undefined when `[tls]` has no usable names. */
export function parseNode(tbl: Tbl, defaults: ConfigDefaults): NodeConfig | undefined {
  const tls = readTls(tbl, defaults);
  const auth = readNodeAuth(tbl);
  return tls ? { tls, auth } : undefined;
}
