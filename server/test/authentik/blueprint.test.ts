import { describe, expect, test } from "bun:test";
import {
  blueprintYaml,
  CONTEXT_DEFAULTS,
  EXPRESSIONS,
  expectJson,
  expectObjects,
} from "../../../scripts/authentik/blueprint-model";
import type { ExpectObject } from "../../../scripts/authentik/blueprint-model";
import { DEFAULTS } from "../../src/authentik/settings";
import { runSetup } from "../../src/authentik/setup";
import { SUDO_EXPRESSIONS } from "../../src/authentik/sudo";
import { defined } from "../support";
import { fakeAuthentik } from "./fake";
import type { Json } from "./fake";

interface Entry {
  model: string;
  id?: string;
  state?: string;
  identifiers: Record<string, unknown>;
  attrs?: Record<string, unknown>;
}

const parsed = () => Bun.YAML.parse(blueprintYaml()) as { entries: Entry[]; metadata: Record<string, unknown> };
const entry = (id: string) => defined(parsed().entries.find((item) => item.id === id));

/** Fills in the context values, as the reader of expect.json does. */
function fill<Value>(value: Value): Value {
  if (typeof value === "string")
    return value.replace(/\{(\w+)\}/g, (_all, name: string) => CONTEXT_DEFAULTS[name] ?? `{${name}}`) as Value;
  if (Array.isArray(value)) return (value as unknown[]).map((item) => fill(item)) as Value;
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)])) as Value;
  return value;
}

describe("the sudo blueprint", () => {
  test("it is YAML and holds the three expressions byte for byte", () => {
    expect(entry("show").attrs?.initial_value).toBe(SUDO_EXPRESSIONS.show);
    expect(entry("check").attrs?.initial_value).toBe(SUDO_EXPRESSIONS.check);
    expect(entry("validate").attrs?.expression).toBe(SUDO_EXPRESSIONS.validate);
    expect(EXPRESSIONS).toEqual(SUDO_EXPRESSIONS);
  });

  test("it has no instantiate label, no client id and no client secret", () => {
    const yaml = blueprintYaml();
    expect(yaml).not.toMatch(/instantiate/);
    const code = yaml
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(code).not.toMatch(/client_id|client_secret/);
    expect(parsed().metadata.labels).toBeUndefined();
  });

  test("it keeps the guard on public_url, the context defaults and the signing key that is only found", () => {
    const yaml = blueprintYaml();
    expect(yaml).toContain("!If [!Context public_url, strict,");
    expect(yaml).toContain('!Format ["%s/sudo/callback", !Context public_url]');
    expect(yaml).toContain("!Context [slug, claude-rc-sudo]");
    expect(yaml).toContain("!Context [admin_group, ak-clauderc-admins]");
    expect(entry("key").state).toBe("created");
    expect(entry("key").attrs).toBeUndefined();
  });

  test("it holds the same objects as the setup, so every expected object is in it", () => {
    const models = parsed().entries.map((item) => item.model);

    for (const object of expectObjects()) {
      const blueprint = parsed().entries.find((item) => JSON.stringify(item.identifiers).includes(identity(object)));
      expect(blueprint).toBeDefined();
    }

    expect(models).toContain("authentik_providers_oauth2.oauth2provider");
    expect(models).toContain("authentik_policies.policybinding");
  });

  test("the generator refuses an expression that a literal block would change", () => {
    const base = { ...EXPRESSIONS };
    expect(() => blueprintYaml({ ...base, show: "a\r\nb" })).toThrow(/carriage return/);
    expect(() => blueprintYaml({ ...base, check: " a\nb" })).toThrow(/not trimmed/);
    expect(() => blueprintYaml({ ...base, validate: "a\nb\n" })).toThrow(/not trimmed/);
    expect(() => blueprintYaml({ ...base, validate: "a \nb" })).toThrow(/trailing space/);
  });
});

/** A string of the object that must appear in the identifiers of its blueprint entry. */
function identity(object: ExpectObject): string {
  if (object.value !== undefined) return object.value.replace(/\{\w+\}/g, "").replace(/^[\s-]+|[\s-]+$/g, "");
  return object.path.includes("bindings/") && object.path.includes("flows") ? "stage" : "group";
}

describe("expect.json and the setup", () => {
  const SLUG = defined(CONTEXT_DEFAULTS.slug);

  async function made() {
    const authentik = fakeAuthentik();
    await runSetup({
      url: "https://auth.example.com/",
      token: "sekret-token",
      apply: true,
      removeOldHub: false,
      settings: { ...DEFAULTS, sudo: true, sudoSlug: SLUG },
      publicUrl: "https://rc.example.com",
      fetch: authentik.fetch,
      log: () => undefined,
    });
    return authentik;
  }

  /** The objects of a list path in the fake. */
  const listOf = (authentik: Awaited<ReturnType<typeof made>>, path: string): Json[] => {
    if (path === "/api/v3/flows/instances/") return authentik.flows;
    if (path === "/api/v3/core/applications/") return authentik.apps;
    if (path === "/api/v3/core/groups/") return authentik.groups;
    if (path === "/api/v3/policies/bindings/") return authentik.bindings;
    return defined(authentik.collections[path]);
  };

  /** Finds the object as the reader of expect.json does: by key and value, or by the pks of the references. */
  function resolve(authentik: Awaited<ReturnType<typeof made>>, object: ExpectObject): Json {
    const items = listOf(authentik, object.path);
    const { key } = object;
    if (key !== undefined) return defined(items.find((json) => json[key] === fill(object.value)));
    const match = Object.entries(object.match ?? {}).map(([field, wanted]) => {
      const reference = wanted as { path: string; key: string; value: string };
      const found = defined(
        listOf(authentik, reference.path).find((json) => json[reference.key] === fill(reference.value)),
      );
      return [field, found.pk] as const;
    });
    return defined(items.find((json) => match.every(([field, pk]) => json[field] === pk)));
  }

  test("each expected object exists in what the setup makes, with the same fields", async () => {
    const authentik = await made();
    const objects = expectObjects();
    expect(objects.length).toBe(10);

    for (const object of objects) {
      const found = resolve(authentik, object);
      expect(found).toMatchObject(fill(object.fields));

      for (const [field, wanted] of Object.entries(object.refs ?? {})) {
        const refs = Array.isArray(wanted) ? wanted : [wanted];
        const pks = refs.map((reference) => {
          const target = defined(
            listOf(authentik, reference.path).find((json) => json[reference.key] === fill(reference.value)),
          );
          return target.pk;
        });
        expect(found[field]).toEqual(Array.isArray(wanted) ? pks : pks[0]);
      }
    }
  });

  test("the expected values are plain JSON that names no provider", () => {
    const text = expectJson();
    const json = JSON.parse(text) as { version: number; objects: ExpectObject[] };
    expect(json.version).toBe(1);
    expect(json.objects.some((object) => object.path.includes("providers"))).toBe(false);
    expect(json.objects.some((object) => object.path.includes("crypto"))).toBe(false);
    expect(text).not.toMatch(/client_id|client_secret/);
  });

  test("a context placeholder never appears in an expression, so a reader can fill the strings safely", () => {
    for (const text of Object.values(EXPRESSIONS)) expect(text).not.toMatch(/\{(slug|admin_group|public_url)\}/);
  });

  test("the expected stage bindings keep their order", () => {
    const orders = expectObjects()
      .filter((object) => object.path === "/api/v3/flows/bindings/")
      .map((object) => object.fields.order);
    expect(orders).toEqual([10, 20]);
  });
});
