/**
 * The one model of the sudo approval objects in authentik. CI turns it into two release files:
 *
 *   claude-rc-sudo-blueprint.yaml         an authentik blueprint. The operator puts it in the watched blueprint folder.
 *   claude-rc-sudo-blueprint.expect.json  the values that a view-only token reads back, to see if authentik still holds them.
 *
 * `server/src/authentik/sudo.ts` makes the same objects through the API. `server/test/authentik/blueprint.test.ts` compares
 * the two, so that they cannot drift apart. The three expressions come from `server/src/authentik/expressions/`.
 *
 * The values that differ per deployment come from the context of the blueprint instance. In a string of the model, they
 * are written `{slug}`, `{public_url}` and `{admin_group}`. The YAML turns them into `!Format` and `!Context`, with the
 * defaults of `CONTEXT_DEFAULTS`. In `expect.json` they stay as written, and the reader fills them in from the same context.
 *
 * Placeholders in `expect.json`: the reader (`server/src/platform/linux/ReadBack.ts`) fills `{slug}`, `{admin_group}` and
 * `{public_url}` from the instance context in exactly these strings, and only when the string is one line:
 * the `value` of an object, the `value` of every reference (in `match` and in `refs`), and each string in `fields`.
 * A string with a newline (an expression) is compared as written, with no filling. A `match` entry that is not a
 * reference is compared as written. Keep any new placeholder to those places, or change the reader with it.
 *
 * Lookup convention of `expect.json` (read by the compare step with GET calls only):
 *  - Every object has `path`, the API list path. `fields` holds the plain values that the blueprint sets on the object.
 *  - An object with one name or slug has `key` and `value`: find it in the list with `?<key>=<value>`.
 *  - An object with no unique name (a stage binding of a flow, the policy binding of the application) has `match` instead,
 *    a map of field to reference, for example `{ "target": <flow>, "stage": <stage> }`. Find the objects of the list, with
 *    each reference replaced by the pk of the object that it names, and take the one whose fields equal `match`.
 *  - A reference is `{ path, key, value }`, the lookup of another object. `refs` on an object maps a field that holds
 *    other objects (the fields of the prompt stage) to such a reference, or to a list of them. They are compared by pk. A list is compared as a set, not by
 *    order: authentik does not promise the order of such a list.
 */
import CHECK from "../../server/src/authentik/expressions/check.py" with { type: "text" };
import SHOW from "../../server/src/authentik/expressions/show.py" with { type: "text" };
import VALIDATE from "../../server/src/authentik/expressions/validate.py" with { type: "text" };

export interface Expressions {
  show: string;
  check: string;
  validate: string;
}

/** Authentik trims text fields, so the expressions are trimmed here, as `SUDO_EXPRESSIONS` does. */
export const EXPRESSIONS: Expressions = { show: SHOW.trim(), check: CHECK.trim(), validate: VALIDATE.trim() };

/** The defaults of the optional context values. `public_url` has none: the blueprint fails without it. */
export const CONTEXT_DEFAULTS: Record<string, string | undefined> = {
  slug: "claude-rc-sudo",
  admin_group: "ak-clauderc-admins",
  public_url: undefined,
};

export type Scalar = string | number | boolean;

/** Another object of the model, by its id. */
export interface Ref {
  ref: string;
}

/** An object that the blueprint only finds, such as the admin group. */
export interface Found {
  find: { model: string; path: string; key: string; value: string };
}

/**
 * The redirect URIs of a provider, all matched strictly. In the YAML they get the guard on `public_url`: without it in the
 * instance context, an invalid choice makes the whole blueprint fail.
 */
export interface Redirects {
  redirects: string[];
}

export type Attr = Scalar | Scalar[] | Ref | Ref[] | Found | Found[] | Redirects;

export interface ModelObject {
  id: string;
  model: string;
  /** Comment lines above the entry. */
  comment?: string[];
  /** `created` only finds the object, and fails if it is missing. */
  state?: string;
  path?: string;
  /** What finds the object in the blueprint, and in the list. One scalar becomes `key` and `value`, else `match`. */
  identifiers: Record<string, Scalar | Ref | Found>;
  attrs: Record<string, Attr>;
  /** False for an object that the view token cannot read. It is then not in `expect.json`. */
  expected: boolean;
}

const ref = (id: string): Ref => ({ ref: id });
export const isRef = (value: unknown): value is Ref => typeof value === "object" && value !== null && "ref" in value;
// `"find" in []` is true, so an array must be ruled out.
export const isFound = (value: unknown): value is Found =>
  typeof value === "object" && value !== null && !Array.isArray(value) && "find" in value;
export const isRedirects = (value: unknown): value is Redirects =>
  typeof value === "object" && value !== null && "redirects" in value;

const ADMIN_GROUP: Found = {
  find: { model: "authentik_core.group", path: "/api/v3/core/groups/", key: "name", value: "{admin_group}" },
};

const PROMPTS = "/api/v3/stages/prompt/prompts/";

const prompt = (id: string, attrs: Record<string, Attr>): ModelObject => ({
  id,
  model: "authentik_stages_prompt.prompt",
  path: PROMPTS,
  identifiers: { name: `{slug} ${id}` },
  attrs: { ...attrs, initial_value_expression: true },
  expected: true,
});

/** The dedicated signing key. The blueprint only finds it. */
const keyObject = (): ModelObject => ({
  id: "key",
  model: "authentik_crypto.certificatekeypair",
  comment: [
    "The dedicated ES256 key is made once by the operator (authentik cannot generate a key pair from a blueprint).",
    'This entry only finds it. If it is missing, "created" tries to create it without certificate data, the',
    "serializer refuses, and the whole blueprint fails instead of building a provider without a signing key.",
  ],
  state: "created",
  path: "/api/v3/crypto/certificatekeypairs/",
  identifiers: { name: "{slug} signing" },
  attrs: {},
  expected: false,
});

/** The passkey stage. */
const passkeyObject = (): ModelObject => ({
  id: "passkey",
  model: "authentik_stages_authenticator_validate.authenticatorvalidatestage",
  path: "/api/v3/stages/authenticator/validate/",
  identifiers: { name: "{slug} passkey" },
  attrs: {
    device_classes: ["webauthn"],
    not_configured_action: "deny",
    last_auth_threshold: "seconds=0",
    webauthn_user_verification: "required",
  },
  expected: true,
});

/** The prompt field that shows the request. */
const showField = (expressions: Expressions): ModelObject =>
  prompt("show", {
    field_key: "sudo_display",
    label: "Request",
    type: "static",
    required: false,
    order: 0,
    initial_value: expressions.show,
  });

/** The prompt field with the request code, which the browser sends back. */
const checkField = (expressions: Expressions): ModelObject => ({
  ...prompt("check", {
    field_key: "sudo_check",
    label: "Request code",
    type: "text",
    required: true,
    order: 1,
    initial_value: expressions.check,
  }),
  comment: [
    "The browser must send this value back. A hidden, static or read-only field is filled again from the current plan.",
  ],
});

/** The policy that checks the request code. */
const validatePolicy = (expressions: Expressions): ModelObject => ({
  id: "validate",
  model: "authentik_policies_expression.expressionpolicy",
  path: "/api/v3/policies/expression/",
  identifiers: { name: "{slug} validate" },
  attrs: { expression: expressions.validate },
  expected: true,
});

/** The prompt stage with its two fields and the validation policy. */
const promptStage = (): ModelObject => ({
  id: "prompt",
  model: "authentik_stages_prompt.promptstage",
  path: "/api/v3/stages/prompt/stages/",
  identifiers: { name: "{slug} prompt" },
  attrs: { fields: [ref("show"), ref("check")], validation_policies: [ref("validate")] },
  expected: true,
});

/** The authorization flow of the approval. */
const flowObject = (): ModelObject => ({
  id: "flow",
  model: "authentik_flows.flow",
  path: "/api/v3/flows/instances/",
  identifiers: { slug: "{slug}-authorization" },
  attrs: {
    name: "{slug} authorization",
    title: "Approve sudo",
    designation: "authorization",
    authentication: "require_authenticated",
    policy_engine_mode: "all",
  },
  expected: true,
});

/** The binding of the prompt stage to the flow, at order 10. */
const promptBinding = (): ModelObject => ({
  id: "binding-prompt",
  model: "authentik_flows.flowstagebinding",
  comment: ["Identified by flow and stage, so that a changed order is set back on the next apply."],
  path: "/api/v3/flows/bindings/",
  identifiers: { target: ref("flow"), stage: ref("prompt") },
  attrs: { order: 10 },
  expected: true,
});

/** The binding of the passkey stage to the flow, at order 20. */
const passkeyBinding = (): ModelObject => ({
  id: "binding-passkey",
  model: "authentik_flows.flowstagebinding",
  path: "/api/v3/flows/bindings/",
  identifiers: { target: ref("flow"), stage: ref("passkey") },
  attrs: { order: 20 },
  expected: true,
});

/** The OAuth2 provider of the sudo application. */
const providerObject = (): ModelObject => ({
  // The token has no right on providers, so the provider is not in expect.json.
  id: "provider",
  model: "authentik_providers_oauth2.oauth2provider",
  path: "/api/v3/providers/oauth2/",
  comment: ["No client_id or client_secret here: authentik makes them on creation, and a partial update keeps them."],
  identifiers: { name: "Provider for {slug}" },
  attrs: {
    client_type: "confidential",
    grant_types: ["authorization_code"],
    sub_mode: "user_username",
    issuer_mode: "per_provider",
    redirect_uris: { redirects: ["{public_url}/sudo/callback"] },
    signing_key: ref("key"),
    authorization_flow: ref("flow"),
    invalidation_flow: {
      find: {
        model: "authentik_flows.flow",
        path: "/api/v3/flows/instances/",
        key: "slug",
        value: "default-provider-invalidation-flow",
      },
    },
    property_mappings: [
      {
        find: {
          model: "authentik_providers_oauth2.scopemapping",
          path: "/api/v3/propertymappings/provider/scope/",
          key: "managed",
          value: "goauthentik.io/providers/oauth2/scope-openid",
        },
      },
    ],
    access_code_validity: "minutes=1",
    access_token_validity: "minutes=5",
    include_claims_in_id_token: true,
  },
  expected: false,
});

/** The sudo application. */
const appObject = (): ModelObject => ({
  id: "app",
  model: "authentik_core.application",
  path: "/api/v3/core/applications/",
  identifiers: { slug: "{slug}" },
  attrs: { name: "{slug}", provider: ref("provider") },
  expected: true,
});

/** The binding that lets the admin role group open the application. */
const adminBinding = (): ModelObject => ({
  id: "admin-binding",
  model: "authentik_policies.policybinding",
  path: "/api/v3/policies/bindings/",
  identifiers: { target: ref("app"), group: ADMIN_GROUP },
  attrs: { order: 10, enabled: true, negate: false, timeout: 30 },
  expected: true,
});

/** The sudo objects, in the order of the YAML. The same objects as `ensureSudo` makes. */
export const sudoModel = (expressions: Expressions): ModelObject[] => [
  keyObject(),
  passkeyObject(),
  showField(expressions),
  checkField(expressions),
  validatePolicy(expressions),
  promptStage(),
  flowObject(),
  promptBinding(),
  passkeyBinding(),
  providerObject(),
  appObject(),
  adminBinding(),
];

// ---- YAML ----

/** `{slug}` in a string becomes a `!Format` of the context values, and a string that is only a placeholder a `!Context`. */
function tagged(text: string): string {
  const names = [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
  if (names.length === 0) return JSON.stringify(text);
  if (text.includes("%")) throw new Error(`a "%" in the template ${text} would break the !Format`);

  const context = (name: string) => {
    const fallback = CONTEXT_DEFAULTS[name];
    if (!(name in CONTEXT_DEFAULTS)) throw new Error(`unknown context value ${name}`);
    return fallback === undefined ? `!Context ${name}` : `!Context [${name}, ${fallback}]`;
  };

  if (names.length === 1 && text === `{${names[0]}}`) return context(names[0]);
  const format = text.replace(/\{\w+\}/g, "%s");
  return `!Format [${[JSON.stringify(format), ...names.map(context)].join(", ")}]`;
}

/** A literal block scalar. It keeps every byte of the text, as long as the checks below hold. */
function block(text: string, indent: string): string {
  if (text.includes("\r")) throw new Error("carriage return in an expression");
  if (/^\s/.test(text) || /\s$/.test(text)) throw new Error("expression is not trimmed");
  if (/[ \t]$/m.test(text)) throw new Error("trailing space on a line: a block scalar would keep it, but check");
  const lines = text.split("\n").map((line) => (line === "" ? "" : indent + line));
  return `|-\n${lines.join("\n")}`;
}

function scalarYaml(value: Scalar, indent: string): string {
  if (typeof value !== "string") return String(value);
  return value.includes("\n") ? block(value, indent) : tagged(value);
}

const tag = (id: string) => `!KeyOf ${id}`;

function findYaml(value: Found): string {
  const { model, key, value: wanted } = value.find;
  return `!Find [${model}, [${key}, ${tagged(wanted)}]]`;
}

function attrYaml(value: Attr, indent: string): string {
  if (Array.isArray(value)) {
    const items = (value as (Scalar | Ref | Found)[]).map((item) => {
      if (isRef(item)) return tag(item.ref);

      return isFound(item) ? findYaml(item) : scalarYaml(item, indent);
    });
    return `[${items.join(", ")}]`;
  }

  if (isRef(value)) return tag(value.ref);
  if (isFound(value)) return findYaml(value);

  if (isRedirects(value)) {
    const pad = indent;
    const guard = '!If [!Context public_url, strict, "public_url is missing in the blueprint instance context"]';
    const items = value.redirects.map((url) => `${pad}- matching_mode: ${guard}\n${pad}  url: ${tagged(url)}`);
    return `\n${pad}# Without public_url in the instance context, the invalid choice makes the whole blueprint fail.\n${items.join("\n")}`;
  }

  return scalarYaml(value, indent);
}

function entryYaml(object: ModelObject): string {
  const lines: string[] = [];
  for (const line of object.comment ?? []) lines.push(`  # ${line}`);
  lines.push(`  - model: ${object.model}`, `    id: ${object.id}`);
  if (object.state) lines.push(`    state: ${object.state}`);
  lines.push("    identifiers:");
  for (const [key, value] of Object.entries(object.identifiers))
    lines.push(`      ${key}: ${attrYaml(value, "          ")}`);
  if (Object.keys(object.attrs).length > 0) lines.push("    attrs:");

  for (const [key, value] of Object.entries(object.attrs))
    lines.push(`      ${key}: ${attrYaml(value, "        ")}`.replace(/: \n/, ":\n"));

  return lines.join("\n");
}

/** The blueprint file. It refuses an expression that a literal block would not keep byte for byte. */
export function blueprintYaml(expressions: Expressions = EXPRESSIONS): string {
  const header = [
    "# claude-rc-launcher sudo approval objects. Generated by scripts/authentik/gen-blueprint.ts from",
    "# server/src/authentik/expressions/. Do not edit it: the release makes it again.",
    '# Instance context: {"public_url": "https://hub.example", "slug": "claude-rc-sudo", "admin_group": "ak-clauderc-admins"}',
    "# public_url is required. slug and admin_group have the defaults above.",
    "version: 1",
    "metadata:",
    "  name: claude-rc-launcher sudo approval",
    "entries:",
  ];
  const entries = sudoModel(expressions).map(entryYaml);
  return `${[...header, entries.join("\n\n")].join("\n")}\n`;
}

// ---- expect.json ----

interface ExpectRef {
  path: string;
  key: string;
  value: string;
}

export interface ExpectObject {
  path: string;
  key?: string;
  value?: string;
  match?: Record<string, ExpectRef | Scalar>;
  refs?: Record<string, ExpectRef | ExpectRef[]>;
  fields: Record<string, Scalar | Scalar[]>;
}

/** How another object is found: by its one name or slug. */
function lookup(object: ModelObject): ExpectRef {
  const entries = Object.entries(object.identifiers);
  if (!object.path || entries.length !== 1 || typeof entries[0][1] !== "string")
    throw new Error(`the object ${object.id} cannot be named by another object`);
  return { path: object.path, key: entries[0][0], value: entries[0][1] };
}

/** The objects of the model by their id. */
type ModelIndex = Map<string, ModelObject>;

/** How an object that `expect.json` holds is found, for a reference to it. */
function referenceTarget(byId: ModelIndex, item: Ref): ExpectRef {
  const object = byId.get(item.ref);
  if (!object?.expected) throw new Error(`${item.ref} is not an object of expect.json`);
  return lookup(object);
}

/** The lookup of an object that a `match` field points to. */
const matchReference = (byId: ModelIndex, item: Ref | Found): ExpectRef =>
  isFound(item) ? { path: item.find.path, key: item.find.key, value: item.find.value } : referenceTarget(byId, item);

/** The references of a value that holds other objects, or null for a plain value. */
function heldObjects(value: Attr, byId: ModelIndex): ExpectRef | ExpectRef[] | null {
  if (isRef(value)) return referenceTarget(byId, value);
  if (Array.isArray(value) && value.some(isRef)) return (value as Ref[]).map((item) => referenceTarget(byId, item));
  return null;
}

/** The plain values of an object, and the fields that hold other objects. */
function expectedAttrs(
  object: ModelObject,
  byId: ModelIndex,
): { fields: ExpectObject["fields"]; refs: Record<string, ExpectRef | ExpectRef[]> } {
  const fields: ExpectObject["fields"] = {};
  const refs: Record<string, ExpectRef | ExpectRef[]> = {};

  for (const [key, value] of Object.entries(object.attrs)) {
    // The token cannot read the provider, so the application field that points to it is left out.
    if (isRef(value) && !byId.get(value.ref)?.expected) continue;
    const held = heldObjects(value, byId);
    if (held) refs[key] = held;
    else fields[key] = value as Scalar | Scalar[];
  }

  return { fields, refs };
}

function expectObject(object: ModelObject, byId: ModelIndex): ExpectObject {
  const { fields, refs } = expectedAttrs(object, byId);
  const entries = Object.entries(object.identifiers);
  const single = entries.length === 1 && typeof entries[0][1] === "string";
  const match = Object.fromEntries(
    entries.map(([key, value]) => [key, isRef(value) || isFound(value) ? matchReference(byId, value) : value]),
  );
  if (!object.path) throw new Error(`the object ${object.id} has no list path`);
  return {
    path: object.path,
    ...(single ? { key: entries[0][0], value: entries[0][1] as string } : { match }),
    ...(Object.keys(refs).length > 0 ? { refs } : {}),
    fields,
  };
}

export function expectObjects(expressions: Expressions = EXPRESSIONS): ExpectObject[] {
  const model = sudoModel(expressions);
  const byId: ModelIndex = new Map(model.map((object) => [object.id, object]));
  return model.filter((object) => object.expected).map((object) => expectObject(object, byId));
}

export function expectJson(expressions: Expressions = EXPRESSIONS): string {
  return `${JSON.stringify({ version: 1, objects: expectObjects(expressions) }, null, 2)}\n`;
}
