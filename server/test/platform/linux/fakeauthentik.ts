// A small authentik and a disk in memory, for the tests of the blueprint step and of its later checks.
import { expectObjects } from "../../../../scripts/authentik/blueprint-model";
import { BLUEPRINT_FILE, blueprintHash } from "../../../src/platform/linux/authentikupdate";
import type { ExpectFile, BlueprintIo } from "../../../src/platform/linux/authentikupdate";
import { defined, requestUrl } from "../../support";

export const FOLDER = "/opt/authentik/blueprints/claude-rc";
export const TARGET = `${FOLDER}/${BLUEPRINT_FILE}`;
export const TOKEN_FILE = "/etc/claude-rc-launcher/updater.token";
export const SETTINGS = { folder: FOLDER, url: "https://auth.example.com", tokenFile: TOKEN_FILE };
export const REPAIR = "run authentik-setup --sudo --apply to repair it";
export const enc = (text: string) => new TextEncoder().encode(text);
const dec = (data: Uint8Array) => new TextDecoder().decode(data);
export const YAML = enc("blueprint v2");
export const EXPECT: ExpectFile = { version: 1, objects: expectObjects() };
export const BLUEPRINT = { yaml: YAML, expect: EXPECT };

export type Row = Record<string, unknown>;
type ExpectEntry = ExpectFile["objects"][number];

/** A small authentik: the objects of expect.json with their pks, and the blueprint instance. */
export function fakeAuthentik(options: { appliedAfterReads?: number; hash?: string; slug?: string } = {}) {
  const slug = options.slug ?? "claude-rc-sudo";
  const adminGroup = "ak-clauderc-admins";
  const values: Record<string, string> = { slug, admin_group: adminGroup };
  const fill = (text: string) => text.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
  const tables = new Map<string, Row[]>();
  let counter = 0;

  const table = (path: string) => {
    let rows = tables.get(path);

    if (!rows) {
      rows = [];
      tables.set(path, rows);
    }

    return rows;
  };

  const named = (reference: { path: string; key: string; value: string }): Row => {
    const value = fill(reference.value);
    let row = table(reference.path).find((item) => item[reference.key] === value);

    if (!row) {
      row = { pk: `pk-${++counter}`, [reference.key]: value };
      table(reference.path).push(row);
    }

    return row;
  };

  const referenced = (refs: ExpectEntry["refs"]): Row =>
    Object.fromEntries(
      Object.entries(refs ?? {}).map(([field, value]) => [
        field,
        Array.isArray(value) ? value.map((item) => named(item).pk) : named(value).pk,
      ]),
    );
  const matched = (match: ExpectEntry["match"]): Row =>
    Object.fromEntries(
      Object.entries(match ?? {}).map(([field, value]) => [field, typeof value === "object" ? named(value).pk : value]),
    );

  const rowOf = (object: ExpectEntry): Row => {
    const row: Row = { pk: `pk-${++counter}` };
    for (const [field, value] of Object.entries(object.fields))
      row[field] = typeof value === "string" ? fill(value) : value;
    if (object.key !== undefined && object.value !== undefined) row[object.key] = fill(object.value);
    return Object.assign(row, referenced(object.refs), matched(object.match));
  };

  for (const object of EXPECT.objects) table(object.path).push(rowOf(object));

  let reads = 0;
  const appliedAfter = options.appliedAfterReads ?? 1;
  const instance = (): Row => ({
    pk: "instance-1",
    name: "claude-rc sudo",
    path: "claude-rc/sudo.yaml",
    status: reads >= appliedAfter ? "successful" : "unknown",
    last_applied_hash: options.hash ?? blueprintHash(YAML),
    context: { public_url: "https://rc.example.com", slug, admin_group: adminGroup },
  });

  const calls: string[] = [];
  const fetchFake = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(requestUrl(input));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

    if (url.pathname === "/api/v3/managed/blueprints/") {
      reads++;
      return json({ results: [instance()] });
    }

    const app = /^\/api\/v3\/core\/applications\/([^/]+)\/$/.exec(url.pathname);

    if (app) {
      const row = table("/api/v3/core/applications/").find((item) => item.slug === app[1]);
      return row ? json(row) : json({ detail: "not found" }, 404);
    }

    const rows = table(url.pathname).filter((row) =>
      [...url.searchParams].every(
        ([key, value]) => key === "page_size" || key === "superuser_full_list" || String(row[key]) === value,
      ),
    );
    return json({ results: rows });
  }) as unknown as typeof fetch;

  return {
    fetch: fetchFake,
    table,
    calls,
    row: (path: string, key: string, value: string) => defined(table(path).find((item) => item[key] === value)),
  };
}

/** A disk in memory, a clock that only sleep moves, and the fake authentik. */
export function fakeIo(
  options: {
    files?: Record<string, string>;
    folder?: boolean;
    authentik?: ReturnType<typeof fakeAuthentik>;
    fetch?: typeof fetch;
  } = {},
) {
  const files = new Map<string, Uint8Array>(
    Object.entries({ [TOKEN_FILE]: "view-token\n", ...options.files }).map(([name, text]) => [name, enc(text)]),
  );
  const dirs = new Set<string>(options.folder === false ? [] : [FOLDER]);
  const writes: { path: string; mode: number }[] = [];
  const renames: [string, string][] = [];
  const state = { clock: 0, sleeps: 0 };
  const authentik = options.authentik ?? fakeAuthentik();
  const io: BlueprintIo = {
    readFile(file) {
      const data = files.get(file);
      if (!data) throw new Error(`ENOENT ${file}`);
      return data;
    },
    writeFile(file, data, mode) {
      writes.push({ path: file, mode });
      files.set(file, data);
    },
    rename(from, to) {
      const data = files.get(from);
      if (!data) throw new Error(`ENOENT ${from}`);
      renames.push([from, to]);
      files.set(to, data);
      files.delete(from);
    },
    remove: (file) => void files.delete(file),
    exists: (file) => files.has(file) || dirs.has(file),
    mkdirp: (dir) => void dirs.add(dir),
    fetch: options.fetch ?? authentik.fetch,
    sleep(ms) {
      state.sleeps++;
      state.clock += ms;
      return Promise.resolve();
    },
    now: () => state.clock,
  };
  const logs: string[] = [];
  const text = (file: string) => (files.has(file) ? dec(defined(files.get(file))) : undefined);
  return { io, files, writes, renames, state, authentik, logs, log: (line: string) => logs.push(line), text };
}
