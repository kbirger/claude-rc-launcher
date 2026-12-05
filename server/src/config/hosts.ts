import { X509Certificate } from "node:crypto";
import { HOST_ID_RE } from "../shared/hostid";
import type { HostAuth, HostConfig } from "./parse";
import type { Tbl } from "./Tbl";

/** True when `url` is not https, or has more than an origin. `text` is the URL as it was written. */
const isMoreThanHttpsOrigin = (url: URL, text: string): boolean =>
  Boolean(
    url.protocol !== "https:" ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    text.replace(/\/$/, "").split("/").length > 3,
  );

/** `undefined` when `url` is an https origin without a path, query, fragment or credentials. */
export function hostUrlProblem(url: string): string | undefined {
  let parsedUrl: URL;

  try {
    parsedUrl = new URL(url);
  } catch {
    return `is not a valid URL: ${url}`;
  }

  if (isMoreThanHttpsOrigin(parsedUrl, url)) {
    return "must be an https:// origin without a path (e.g. https://10.0.0.5:8443)";
  }

  return undefined;
}

/** The `id` of a host: required, not `local`, well formed and not used before. A used id is added to `seen`. */
function readHostId(hostTable: Tbl, seen: Set<string>): string | undefined {
  const id = hostTable.str("id", { req: true });
  if (id === undefined) return undefined;
  const { problems } = hostTable;
  if (id === "local") problems.push(`${hostTable.path("id")}: "local" is reserved for this host`);
  else if (!HOST_ID_RE.test(id)) problems.push(`${hostTable.path("id")} must match ${HOST_ID_RE.source}`);
  else if (seen.has(id)) problems.push(`${hostTable.path("id")}: duplicate host id ${id}`);
  seen.add(id);
  return id;
}

function readHostUrl(hostTable: Tbl): string | undefined {
  const url = hostTable.str("url", { req: true });
  if (url === undefined) return undefined;
  const problem = hostUrlProblem(url);
  if (problem) hostTable.problems.push(`${hostTable.path("url")} ${problem}`);
  return url;
}

/** The pinned certificate of a host: the text of the file in `ca_file`, which must be a PEM certificate. */
function readHostCertificate(hostTable: Tbl): string | undefined {
  const ca = hostTable.file("ca_file", "public", { req: true });
  if (ca === undefined) return undefined;

  try {
    new X509Certificate(ca);
  } catch {
    hostTable.problems.push(
      `${hostTable.path("ca_file")} is not a valid PEM certificate (copy the node's node-cert.pem)`,
    );
  }

  return ca;
}

/** The auth of a host for each value of `type`. An unusable value is a problem, and `secret_file` is then ignored. */
function authFor(authTable: Tbl, type: string | undefined): HostAuth | undefined {
  if (type === "hub_key") {
    if (authTable.has("secret_file"))
      authTable.problems.push(`${authTable.path("secret_file")} is only for type = "secret"`);
    authTable.skip("secret_file");
    return { type: "hub_key" };
  }

  if (type === "secret") {
    const secret = authTable.file("secret_file", "secret", { req: true });
    return secret === undefined ? undefined : { type: "secret", secret };
  }

  if (type === undefined) return undefined;

  authTable.problems.push(
    type === "oidc"
      ? `${authTable.path("type")} = "oidc" was replaced by "hub_key" (the hub signs each request with its own key)`
      : `${authTable.path("type")} must be "hub_key" or "secret"`,
  );
  authTable.skip("secret_file");
  return undefined;
}

function readHostAuth(hostTable: Tbl): HostAuth | undefined {
  const authTable = hostTable.table("auth");

  if (!authTable) {
    hostTable.problems.push(`${hostTable.path("auth")} is required`);
    return undefined;
  }

  const auth = authFor(authTable, authTable.str("type", { req: true }));
  authTable.finish();
  return auth;
}

/** The name of a host: `name`, else its id, else empty. */
function readHostName(hostTable: Tbl, id: string | undefined): string {
  return hostTable.str("name") ?? id ?? "";
}

/** One `[[hosts]]` row. A row with a problem gives no host. */
function parseHost(hostTable: Tbl, seen: Set<string>): HostConfig | undefined {
  const id = readHostId(hostTable, seen);
  const name = readHostName(hostTable, id);
  const url = readHostUrl(hostTable);
  const ca = readHostCertificate(hostTable);
  const serverName = hostTable.str("server_name");
  const auth = readHostAuth(hostTable);
  hostTable.finish();
  if (id === undefined || url === undefined || ca === undefined || !auth) return undefined;
  return { id, name, url, ca, ...(serverName ? { serverName } : {}), auth };
}

/** The `[[hosts]]` rows of a hub file, in file order. A host id may be used once. */
export function parseHosts(tbl: Tbl): HostConfig[] {
  const seen = new Set<string>();
  const hosts: HostConfig[] = [];

  for (const hostTable of tbl.tables("hosts") ?? []) {
    const host = parseHost(hostTable, seen);
    if (host) hosts.push(host);
  }

  return hosts;
}
