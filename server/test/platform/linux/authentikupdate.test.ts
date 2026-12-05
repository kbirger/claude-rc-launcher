import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { expectObjects } from "../../../../scripts/authentik/blueprint-model";
import {
  applyBlueprint,
  BLUEPRINT_FILE,
  BLUEPRINT_PREV,
  blueprintHash,
} from "../../../src/platform/linux/authentikupdate";
import type { ExpectFile, BlueprintIo } from "../../../src/platform/linux/authentikupdate";
import { defined, requestUrl } from "../../support";

const FOLDER = "/opt/authentik/blueprints/claude-rc";
const TARGET = `${FOLDER}/${BLUEPRINT_FILE}`;
const TOKEN_FILE = "/etc/claude-rc-launcher/updater.token";
const SETTINGS = { folder: FOLDER, url: "https://auth.example.com", tokenFile: TOKEN_FILE };
const REPAIR = "run authentik-setup --sudo --apply to repair it";
const enc = (text: string) => new TextEncoder().encode(text);
const dec = (data: Uint8Array) => new TextDecoder().decode(data);
const YAML = enc("blueprint v2");
const EXPECT: ExpectFile = { version: 1, objects: expectObjects() };
const BLUEPRINT = { yaml: YAML, expect: EXPECT };

type Row = Record<string, unknown>;
type ExpectEntry = ExpectFile["objects"][number];

/** A small authentik: the objects of expect.json with their pks, and the blueprint instance. */
function fakeAuthentik(options: { appliedAfterReads?: number; hash?: string; slug?: string } = {}) {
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
function fakeIo(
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

describe("blueprintHash", () => {
  test("is the lowercase hex sha512 of the bytes, like last_applied_hash of authentik", () => {
    expect(blueprintHash(YAML)).toBe(createHash("sha512").update(YAML).digest("hex"));
  });
});

describe("applyBlueprint: the write", () => {
  test("the first file: a dot file in the folder, then a rename, mode 0644, no .prev", async () => {
    const machine = fakeIo();
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("updated");
    expect(machine.writes).toHaveLength(1);
    expect(machine.writes[0].path).toMatch(/^\/opt\/authentik\/blueprints\/claude-rc\/\.sudo\.yaml\.\w+$/);
    expect(machine.writes[0].mode).toBe(0o644);
    expect(machine.renames).toEqual([[machine.writes[0].path, TARGET]]);
    expect(machine.text(TARGET)).toBe("blueprint v2");
    expect(machine.files.has(BLUEPRINT_PREV)).toBe(false);
    expect(machine.logs).toContain("authentik matches the release");
  });

  test("an old file is copied to .prev outside the watched folder before the rename", async () => {
    const machine = fakeIo({ files: { [TARGET]: "blueprint v1" } });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("updated");
    expect(machine.text(BLUEPRINT_PREV)).toBe("blueprint v1");
    expect(BLUEPRINT_PREV.startsWith(`${FOLDER}/`)).toBe(false);
    expect(machine.writes.map((item) => item.path)[0]).toBe(BLUEPRINT_PREV);
    expect(machine.writes.some((item) => item.path.startsWith(FOLDER) && item.path.endsWith(".prev"))).toBe(false);
    expect(machine.text(TARGET)).toBe("blueprint v2");
  });

  test("the same sum: no write, and the read-back still runs", async () => {
    const machine = fakeIo({ files: { [TARGET]: "blueprint v2" } });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("up-to-date");
    expect(machine.writes).toEqual([]);
    expect(machine.renames).toEqual([]);
    expect(machine.logs).toContain("the authentik blueprint is up to date");
    expect(machine.logs).toContain("authentik matches the release");
    expect(machine.authentik.calls.some((line) => line.includes("/api/v3/managed/blueprints/"))).toBe(true);
  });

  test("the read-back only sends GET with the view token", async () => {
    const seen: { method: string; auth: string | null }[] = [];
    const authentik = fakeAuthentik();
    const machine = fakeIo({
      authentik,
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        seen.push({ method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization") });
        return authentik.fetch(input, init);
      }) as typeof fetch,
    });
    await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(seen.length).toBeGreaterThan(5);
    expect(seen.every((item) => item.method === "GET" && item.auth === "Bearer view-token")).toBe(true);
  });
});

describe("applyBlueprint: the read-back", () => {
  test("the instance turns successful on the third poll: updated", async () => {
    const machine = fakeIo({ authentik: fakeAuthentik({ appliedAfterReads: 3 }) });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("updated");
    expect(machine.state.sleeps).toBe(2);
    expect(machine.state.clock).toBe(6000);
  });

  test("a field that differs: failed, names the field and the repair command", async () => {
    const authentik = fakeAuthentik();
    authentik.row("/api/v3/stages/authenticator/validate/", "name", "claude-rc-sudo passkey").not_configured_action =
      "skip";
    const machine = fakeIo({ authentik });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("not_configured_action");
    expect(result.error).toContain("claude-rc-sudo passkey");
    expect(result.error).toContain(REPAIR);
  });

  test("a reference that differs (the stage fields of the prompt): failed", async () => {
    const authentik = fakeAuthentik();
    const stage = authentik.row("/api/v3/stages/prompt/stages/", "name", "claude-rc-sudo prompt");
    stage.fields = (stage.fields as string[]).slice(1);
    const machine = fakeIo({ authentik });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("fields");
  });

  test("the fields use the slug of the instance context", async () => {
    const machine = fakeIo({ authentik: fakeAuthentik({ slug: "other-slug" }) });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("updated");
  });

  test("an extra stage in the flow: failed, and the message says somebody changed the flow", async () => {
    const authentik = fakeAuthentik();
    const flow = authentik.row("/api/v3/flows/instances/", "slug", "claude-rc-sudo-authorization");
    authentik.table("/api/v3/flows/bindings/").push({ pk: "extra", target: flow.pk, stage: "evil-stage", order: 5 });
    const machine = fakeIo({ authentik });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("somebody changed the flow");
    expect(result.error).toContain("another stage");
    expect(result.error).toContain(REPAIR);
  });

  test("the instance reports an error: failed with the status", async () => {
    const authentik = fakeAuthentik();
    const machine = fakeIo({
      authentik,
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        if (requestUrl(input).includes("/managed/blueprints/"))
          return Promise.resolve(
            new Response(
              JSON.stringify({
                results: [
                  {
                    pk: "i",
                    name: "claude-rc sudo",
                    path: "claude-rc/sudo.yaml",
                    status: "error",
                    last_applied_hash: blueprintHash(YAML),
                    context: {},
                  },
                ],
              }),
            ),
          );
        return authentik.fetch(input, init);
      }) as typeof fetch,
    });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("error");
    expect(result.error).toContain(REPAIR);
  });

  const instanceOnly = (authentik: ReturnType<typeof fakeAuthentik>, instances: unknown[]): typeof fetch =>
    ((input: string | URL | Request, init?: RequestInit) =>
      requestUrl(input).includes("/managed/blueprints/")
        ? Promise.resolve(new Response(JSON.stringify({ results: instances })))
        : authentik.fetch(input, init)) as typeof fetch;

  test("a blueprint instance that does not exist yet: failed, with the instance name", async () => {
    const authentik = fakeAuthentik();
    const machine = fakeIo({ authentik, fetch: instanceOnly(authentik, []) });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log, limitMs: 6000 });
    expect(result.status).toBe("failed");
    expect(result.error).toContain('the blueprint instance "claude-rc sudo" does not exist in authentik yet');
  });

  test("a context without slug and admin group falls back to the defaults", async () => {
    const authentik = fakeAuthentik();
    const known = { pk: "i", name: "claude-rc sudo", path: "claude-rc/sudo.yaml", status: "successful", context: {} };
    const machine = fakeIo({
      authentik,
      fetch: instanceOnly(authentik, [{ ...known, last_applied_hash: blueprintHash(YAML) }]),
    });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("updated");
  });

  test("an object that is missing in authentik: failed, names the object and its list", async () => {
    const authentik = fakeAuthentik();
    authentik.table("/api/v3/stages/authenticator/validate/").splice(0);
    const machine = fakeIo({ authentik });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log, limitMs: 6000 });
    expect(result.status).toBe("failed");
    expect(result.error).toContain('the object "claude-rc-sudo passkey" (/api/v3/stages/authenticator/validate/)');
    expect(result.error).toContain("is missing in authentik");
  });

  test("a field value that is long is cut at 80 characters in the message", async () => {
    const authentik = fakeAuthentik();
    authentik.row("/api/v3/stages/authenticator/validate/", "name", "claude-rc-sudo passkey").not_configured_action =
      "x".repeat(200);
    const machine = fakeIo({ authentik });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log, limitMs: 6000 });
    expect(result.error).toContain(`"${"x".repeat(76)}...`);
    expect(result.error).not.toContain("x".repeat(78));
  });

  test("the last applied hash belongs to another file: failed", async () => {
    const machine = fakeIo({ authentik: fakeAuthentik({ hash: blueprintHash(enc("old")) }) });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("hash");
  });

  test("authentik never answers: failed after the limit, on the fake clock", async () => {
    const machine = fakeIo({
      fetch: (() => Promise.reject(new Error("connect ECONNREFUSED"))) as unknown as typeof fetch,
    });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log, limitMs: 90_000 });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("ECONNREFUSED");
    expect(result.error).toContain(REPAIR);
    expect(machine.state.clock).toBeGreaterThanOrEqual(90_000);
    expect(machine.state.clock).toBeLessThan(96_000);
    expect(machine.text(TARGET)).toBe("blueprint v2");
  });

  test("a last poll that the limit cuts short does not hide the problem of the earlier polls", async () => {
    const authentik = fakeAuthentik({ hash: blueprintHash(enc("old")) });
    let polls = 0;
    const machine = fakeIo({
      authentik,
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        // The first poll finds the wrong hash. Later polls are cut by the limit, as the real signal does.
        const address = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (address.includes("/managed/blueprints/") && ++polls > 2)
          return Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));
        return authentik.fetch(input, init);
      }) as typeof fetch,
    });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log, limitMs: 9000 });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("hash");
    expect(result.error).not.toContain("did not answer");
  });

  test("a fetch that hangs is cut by the abort signal of the poll", async () => {
    let signal: AbortSignal | null | undefined;
    const machine = fakeIo({
      fetch: ((_input: string | URL | Request, init?: RequestInit) => {
        signal = init?.signal;
        return new Promise((_resolve, reject) =>
          signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          }),
        );
      }) as unknown as typeof fetch,
    });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log, limitMs: 50 });
    expect(result.status).toBe("failed");
    expect(signal).toBeDefined();
  });
});

describe("applyBlueprint: nothing to write to", () => {
  test("the folder is missing: failed with the reason, nothing written", async () => {
    const machine = fakeIo({ folder: false });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("failed");
    expect(result.error).toContain(FOLDER);
    expect(machine.writes).toEqual([]);
    expect(machine.authentik.calls).toEqual([]);
  });

  test("an empty token file: failed with the reason, nothing written", async () => {
    const machine = fakeIo({ files: { [TOKEN_FILE]: " \n" } });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("failed");
    expect(result.error).toContain(TOKEN_FILE);
    expect(result.error).toContain("empty");
    expect(machine.writes).toEqual([]);
    expect(machine.authentik.calls).toEqual([]);
  });

  test("a missing token file: failed naming the file, nothing written, no authentik call", async () => {
    const machine = fakeIo();
    machine.files.delete(TOKEN_FILE);
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("failed");
    expect(result.error).toContain(TOKEN_FILE);
    expect(result.error).toContain("ENOENT");
    expect(result.error).toContain(REPAIR);
    expect(machine.writes).toEqual([]);
    expect(machine.renames).toEqual([]);
    expect(machine.authentik.calls).toEqual([]);
  });

  test("a token file that group or others may read: failed with the reason, nothing written", async () => {
    const machine = fakeIo();

    machine.io.assertOwnerOnly = () => {
      throw new Error("mode 644: the file must be readable by its owner only");
    };

    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("mode 644");
    expect(machine.writes).toEqual([]);
    expect(machine.authentik.calls).toEqual([]);
  });

  test("a blueprint folder that another user can write: failed naming the folder, nothing written", async () => {
    const machine = fakeIo();

    machine.io.assertRootOnlyFolder = (dir) => {
      throw new Error(`${dir} can be written by a user other than root (others can write)`);
    };

    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("failed");
    expect(result.error).toContain(FOLDER);
    expect(result.error).toContain("others can write");
    expect(result.error).toContain(REPAIR);
    expect(machine.writes).toEqual([]);
    expect(machine.renames).toEqual([]);
    expect(machine.authentik.calls).toEqual([]);
  });

  test("a view token of a superuser: failed at once, and the user is asked for once", async () => {
    const machine = fakeIo({
      fetch: (() =>
        Promise.resolve(
          new Response(JSON.stringify({ user: { username: "akadmin", is_superuser: true } }), { status: 200 }),
        )) as unknown as typeof fetch,
    });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("superuser");
    expect(result.error).toContain("akadmin");
    expect(machine.state.sleeps).toBe(0);
  });

  test("a view token that is not a superuser passes, and the user is read once per apply", async () => {
    const authentik = fakeAuthentik({ appliedAfterReads: 2 });
    const inner = authentik.fetch;
    let asked = 0;
    const counting = ((input: string | URL | Request, init?: RequestInit) => {
      if (new URL(requestUrl(input)).pathname === "/api/v3/core/users/me/") {
        asked++;
        return Promise.resolve(new Response(JSON.stringify({ user: { is_superuser: false } }), { status: 200 }));
      }

      return inner(input, init);
    }) as unknown as typeof fetch;
    const machine = fakeIo({ authentik, fetch: counting });
    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("updated");
    expect(machine.state.sleeps).toBeGreaterThan(0);
    expect(asked).toBe(1);
  });

  test("a refused token (401 or 403) fails at once, not after the limit", async () => {
    for (const status of [401, 403]) {
      const machine = fakeIo({
        fetch: (() =>
          Promise.resolve(new Response(JSON.stringify({ detail: "no" }), { status }))) as unknown as typeof fetch,
      });
      const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log, limitMs: 90_000 });
      expect(result.status).toBe("failed");
      expect(result.error).toContain(`HTTP ${status}`);
      expect(result.error).toContain(TOKEN_FILE);
      expect(machine.state.sleeps).toBe(0);
    }
  });

  test("a write that fails: failed with the reason, the dot file is removed", async () => {
    const machine = fakeIo();

    machine.io.rename = () => {
      throw new Error("EXDEV cross-device link");
    };

    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("EXDEV");
    expect([...machine.files.keys()].some((file) => file.startsWith(`${FOLDER}/.`))).toBe(false);
  });

  test("a failed cleanup of the dot file does not hide the write error", async () => {
    const machine = fakeIo();

    machine.io.rename = () => {
      throw new Error("EXDEV cross-device link");
    };

    machine.io.remove = () => {
      throw new Error("EACCES remove");
    };

    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result).toEqual({
      status: "failed",
      error: `the authentik blueprint was not written: EXDEV cross-device link. ${REPAIR}`,
    });
    expect(machine.authentik.calls).toEqual([]);
  });

  test("a copy of the old file that fails stops before the new file is written", async () => {
    const machine = fakeIo({ files: { [TARGET]: "blueprint v1" } });
    const writeFile = machine.io.writeFile.bind(machine.io);

    machine.io.writeFile = (file, data, mode) => {
      if (file === BLUEPRINT_PREV) throw new Error("ENOSPC no space");
      writeFile(file, data, mode);
    };

    const result = await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(result.status).toBe("failed");
    expect(result.error).toBe(`the authentik blueprint was not written: ENOSPC no space. ${REPAIR}`);
    expect(machine.renames).toEqual([]);
    expect(machine.text(TARGET)).toBe("blueprint v1");
    expect(machine.authentik.calls).toEqual([]);
  });

  test("the logs of a replaced file name the copy, the new file and the match, in this order", async () => {
    const machine = fakeIo({ files: { [TARGET]: "blueprint v1" } });
    await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(machine.logs).toEqual([
      `copied the old authentik blueprint to ${BLUEPRINT_PREV}`,
      `wrote the authentik blueprint to ${TARGET}`,
      "authentik matches the release",
    ]);
  });

  test("the token is trimmed, and a token file check that throws is named in the failure", async () => {
    const seen: (string | null)[] = [];
    const authentik = fakeAuthentik();
    const machine = fakeIo({
      authentik,
      files: { [TOKEN_FILE]: "  view-token \n" },
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        seen.push(new Headers(init?.headers).get("authorization"));
        return authentik.fetch(input, init);
      }) as typeof fetch,
    });
    await applyBlueprint(machine.io, SETTINGS, BLUEPRINT, { log: machine.log });
    expect(seen.every((auth) => auth === "Bearer view-token")).toBe(true);

    const unsafe = fakeIo();

    unsafe.io.assertOwnerOnly = () => {
      throw new Error("mode 644");
    };

    expect(await applyBlueprint(unsafe.io, SETTINGS, BLUEPRINT, { log: unsafe.log })).toEqual({
      status: "failed",
      error: `the authentik token file ${TOKEN_FILE} cannot be used: mode 644. ${REPAIR}`,
    });
  });
});
