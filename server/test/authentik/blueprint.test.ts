import { describe, expect, test } from "bun:test";
import {
  blueprintYaml,
  CONTEXT_DEFAULTS,
  EXPRESSIONS,
  expectJson,
  expectObjects,
  isFound,
  isRedirects,
  isRef,
  sudoModel,
} from "../../../scripts/authentik/blueprint-model";
import type { Attr, Found, ModelObject, ExpectObject } from "../../../scripts/authentik/blueprint-model";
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
const PUBLIC_URL = "https://rc.example.com";

/** Fills in the context values, as the reader of expect.json does. */
function fill<Value>(value: Value): Value {
  if (typeof value === "string")
    return value.replace(/\{(\w+)\}/g, (_all, name: string) =>
      name === "public_url" ? PUBLIC_URL : (CONTEXT_DEFAULTS[name] ?? `{${name}}`),
    ) as Value;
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

  // The fake-authentik test below covers the content of every object. This one covers that the YAML has exactly the model.
  test("it has one entry for each object of the model, with the model of each", () => {
    const entries = parsed().entries.map((item) => [item.id, item.model]);
    expect(entries).toEqual(sudoModel(EXPRESSIONS).map((object) => [object.id, object.model]));
  });

  test("the generator refuses an expression that a literal block would change", () => {
    const base = { ...EXPRESSIONS };
    expect(() => blueprintYaml({ ...base, show: "a\r\nb" })).toThrow(/carriage return/);
    expect(() => blueprintYaml({ ...base, check: " a\nb" })).toThrow(/not trimmed/);
    expect(() => blueprintYaml({ ...base, validate: "a\nb\n" })).toThrow(/not trimmed/);
    expect(() => blueprintYaml({ ...base, validate: "a \nb" })).toThrow(/trailing space/);
  });
});

describe("the blueprint model and the setup", () => {
  async function made() {
    const authentik = fakeAuthentik();
    await runSetup({
      url: "https://auth.example.com/",
      token: "sekret-token",
      apply: true,
      removeOldHub: false,
      settings: { ...DEFAULTS, sudo: true, sudoSlug: defined(CONTEXT_DEFAULTS.slug) },
      publicUrl: PUBLIC_URL,
      fetch: authentik.fetch,
      log: () => undefined,
    });
    return authentik;
  }

  type Fake = Awaited<ReturnType<typeof made>>;

  /** The objects of a list path in the fake. */
  const listOf = (authentik: Fake, path: string): Json[] => {
    if (path === "/api/v3/flows/instances/") return authentik.flows;
    if (path === "/api/v3/core/applications/") return authentik.apps;
    if (path === "/api/v3/core/groups/") return authentik.groups;
    if (path === "/api/v3/policies/bindings/") return authentik.bindings;
    if (path === "/api/v3/providers/oauth2/") return authentik.providers;
    if (path === "/api/v3/crypto/certificatekeypairs/") return authentik.keys;
    return defined(authentik.collections[path]);
  };

  /** The pk of an object that the blueprint only finds. The fake has the scope mappings as `managed-<name>`. */
  function foundPk(authentik: Fake, found: Found): unknown {
    const { path, key, value } = found.find;
    if (path.includes("propertymappings")) return `managed-${defined(/scope-(\w+)$/.exec(value))[1]}`;
    return defined(listOf(authentik, path).find((json) => json[key] === fill(value))).pk;
  }

  /** The object of the model, as the fake stores it. */
  function stored(authentik: Fake, byId: Map<string, ModelObject>, object: ModelObject): Json {
    const wanted = Object.entries(object.identifiers).map(([key, value]) => {
      if (isRef(value)) return [key, storedBy(authentik, byId, value.ref).pk] as const;
      if (isFound(value)) return [key, foundPk(authentik, value)] as const;
      return [key, fill(value)] as const;
    });
    return defined(
      listOf(authentik, defined(object.path)).find((json) => wanted.every(([key, value]) => json[key] === value)),
    );
  }

  const storedBy = (authentik: Fake, byId: Map<string, ModelObject>, id: string) =>
    stored(authentik, byId, defined(byId.get(id)));

  /** What the fake must hold for an attribute. A list of references or of plain values is compared as a set. */
  function want(authentik: Fake, byId: Map<string, ModelObject>, attr: Attr): unknown {
    if (isRef(attr)) return storedBy(authentik, byId, attr.ref).pk;
    if (isFound(attr)) return foundPk(authentik, attr);
    if (isRedirects(attr)) return attr.redirects.map((url) => ({ matching_mode: "strict", url: fill(url) }));
    if (Array.isArray(attr)) return asSet((attr as Attr[]).map((item) => want(authentik, byId, item)));
    return fill(attr);
  }

  const asSet = (list: unknown[]) => list.map((item) => JSON.stringify(item)).sort();

  /**
   * Fields that the setup sends or that authentik makes, and that the blueprint leaves out on purpose:
   * the ids that authentik gives, and the client id and secret, which authentik makes on creation.
   */
  const NOT_IN_THE_BLUEPRINT = ["pk", "policybindingmodel_ptr_id", "client_id", "client_secret"];

  const modelFields = (object: ModelObject) =>
    [...Object.keys(object.identifiers), ...Object.keys(object.attrs)].sort();
  const setupFields = (found: Json) =>
    Object.keys(found)
      .filter((key) => !NOT_IN_THE_BLUEPRINT.includes(key))
      .sort();

  test("every object of the model equals what the setup makes, in both directions", async () => {
    const authentik = await made();
    const model = sudoModel(EXPRESSIONS);
    const byId = new Map(model.map((object) => [object.id, object]));
    // The key pair is made by authentik itself, and the blueprint only finds it.
    const objects = model.filter((object) => object.id !== "key");
    expect(objects.map((object) => object.id)).toEqual([
      "passkey",
      "show",
      "check",
      "validate",
      "prompt",
      "flow",
      "binding-prompt",
      "binding-passkey",
      "provider",
      "app",
      "admin-binding",
    ]);

    for (const object of objects) {
      const found = stored(authentik, byId, object);
      // A field that only the setup sends, or only the blueprint sets, fails here and names the object.
      expect({ object: object.id, fields: setupFields(found) }).toEqual({
        object: object.id,
        fields: modelFields(object),
      });

      for (const [key, attr] of Object.entries(object.attrs)) {
        const have = Array.isArray(attr) ? asSet(found[key] as unknown[]) : found[key];
        expect({ object: object.id, key, value: have }).toEqual({
          object: object.id,
          key,
          value: want(authentik, byId, attr),
        });
      }
    }
  });

  test("a field that the setup gains and the model lacks is caught", async () => {
    const authentik = await made();
    const object = defined(sudoModel(EXPRESSIONS).find((item) => item.id === "flow"));
    const flow = defined(authentik.flows.find((json) => json.slug === "claude-rc-sudo-authorization"));
    expect(setupFields(flow)).toEqual(modelFields(object));
    // As if sudo.ts sent one more flow setting.
    flow.compatibility_mode = "none";
    expect(setupFields(flow)).not.toEqual(modelFields(object));
    // The same for the provider, whose settings are not in expect.json.
    const provider = defined(authentik.providers.find((json) => json.name === "Provider for claude-rc-sudo"));
    expect(setupFields(provider)).toEqual(
      modelFields(defined(sudoModel(EXPRESSIONS).find((item) => item.id === "provider"))),
    );
  });

  test("each expected object exists in what the setup makes, with the same fields and references", async () => {
    const authentik = await made();
    const model = sudoModel(EXPRESSIONS);
    const byId = new Map(model.map((object) => [object.id, object]));
    const objects = expectObjects();
    expect(objects.length).toBe(10);

    for (const [index, object] of objects.entries()) {
      const source = defined(model.filter((item) => item.expected)[index]);
      const found = stored(authentik, byId, source);
      expect(found).toMatchObject(fill(object.fields));

      for (const [field, wanted] of Object.entries(object.refs ?? {})) {
        const refs = Array.isArray(wanted) ? wanted : [wanted];
        const pks = refs.map(
          (reference) =>
            defined(listOf(authentik, reference.path).find((json) => json[reference.key] === fill(reference.value))).pk,
        );
        expect(Array.isArray(wanted) ? asSet(found[field] as unknown[]) : found[field]).toEqual(
          Array.isArray(wanted) ? asSet(pks) : pks[0],
        );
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
    expect(json.objects.find((object) => object.path.includes("core/applications"))?.refs).toBeUndefined();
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
