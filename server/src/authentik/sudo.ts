/**
 * The sudo part of the authentik setup (see docs/superpowers/specs/2026-12-02-sudo-approval-design.md, "Authentik setup script").
 * It makes the dedicated signing key, the flow that shows the request and asks for a passkey, the provider and the application.
 * Like the rest of the setup, it only describes a change unless `apply` is set, and it changes only what differs.
 */
import { createHash } from "node:crypto";
import { ensureApplication, scopeMappingPk } from "./apps";
import { guarded } from "./ctx";
import type { Ctx, Json, Pk } from "./ctx";
// Text imports, so that the expressions are in the compiled binary.
import CHECK from "./expressions/check.py" with { type: "text" };
import SHOW from "./expressions/show.py" with { type: "text" };
import VALIDATE from "./expressions/validate.py" with { type: "text" };
import { sameRedirects } from "./redirects";
import type { Redirect } from "./redirects";
import { sudoNames } from "./settings";
import type { Settings } from "./settings";
import { POLICY_BINDINGS, sudoStructureProblems, targeting } from "./sudochecks";

export interface Jwk {
  kid: string;
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

/** What the hub and the nodes need. The client secret is only there after `--apply`, and it is never logged. */
export interface SudoResult {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  jwk: Jwk;
  fingerprint: string;
}

/** The expressions that passed the spike test. Authentik trims text fields, so the setup sends and compares trimmed text. */
export const SUDO_EXPRESSIONS = { show: SHOW.trim(), check: CHECK.trim(), validate: VALIDATE.trim() };

/** SHA-256 in hex of the public key as `{"crv","kty","x","y"}` in that order, without spaces. The node install checks the same value. */
export function jwkFingerprint(jwk: Pick<Jwk, "crv" | "kty" | "x" | "y">): string {
  // eslint-disable-next-line id-length -- `x` and `y` are the member names that the JWK format defines
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return createHash("sha256").update(canonical).digest("hex");
}

/** The nodes pin this key. A short life would make every node stop working at the end of it. */
const KEY_VALIDITY_DAYS = 3650;

const isPk = (pk: Pk | undefined): pk is Pk => pk !== undefined;

/** Equal values. A list is equal when it holds the same items in any order. */
function same(have: unknown, want: unknown): boolean {
  if (!Array.isArray(want)) return have === want;
  if (!Array.isArray(have) || have.length !== want.length) return false;
  const sorted = (list: unknown[]) => list.map((item) => JSON.stringify(item)).sort();
  return JSON.stringify(sorted(have)) === JSON.stringify(sorted(want));
}

interface Wanted {
  /** The object in words, for example `the stage "claude-rc-sudo passkey"`. */
  what: string;
  /** The list path. It also creates the object, unless `create` says otherwise. */
  path: string;
  key: "name" | "slug";
  value: string;
  /** The path that changes one object. */
  itemPath: (json: Json) => string;
  body: Record<string, unknown>;
  /** A field that needs its own comparison. */
  compare?: Record<string, (have: unknown) => boolean>;
  /** Reads a found object again at `itemPath`, for a list that leaves out fields. */
  readInFull?: boolean;
}

const byPk = (path: string) => (json: Json) => `${path}${String(json.pk)}/`;

/** Finds the object by name or slug. It creates it when it is missing, and it changes the fields that differ. */
async function ensure(ctx: Ctx, wanted: Wanted): Promise<Json | undefined> {
  const listed = await guarded(`read ${wanted.what}`, () =>
    ctx.find(`${wanted.path}?page_size=200`, wanted.key, wanted.value),
  );
  const readFull = async (json: Json) =>
    (await guarded(`read ${wanted.what}`, () => ctx.call("GET", wanted.itemPath(json)))) ?? json;
  const found = listed && wanted.readInFull ? await readFull(listed) : listed;
  if (!found)
    return await guarded(`create ${wanted.what}`, () =>
      ctx.write(`create ${wanted.what}`, "POST", wanted.path, wanted.body),
    );
  const differs = Object.keys(wanted.body).filter(
    (field) => !(wanted.compare?.[field] ?? ((have: unknown) => same(have, wanted.body[field])))(found[field]),
  );

  if (differs.length === 0) {
    ctx.log(`ok: ${wanted.what} is up to date`);
    return found;
  }

  const what = `update ${wanted.what} (${differs.join(", ")})`;
  const change = Object.fromEntries(differs.map((field) => [field, wanted.body[field]]));
  await guarded(what, () => ctx.write(what, "PATCH", wanted.itemPath(found), change));
  return found;
}

/**
 * The dedicated ES256 key. Authentik makes the key pair itself, so the private key never leaves it.
 * `usable` is false when the key cannot sign the tickets. The provider must then stay as it is.
 */
async function ensureKey(ctx: Ctx, name: string): Promise<{ key?: Json; usable: boolean }> {
  const path = "/api/v3/crypto/certificatekeypairs/?page_size=200";
  const what = `the key pair "${name}"`;
  const found = await guarded(`read ${what}`, () => ctx.find(path, "name", name));

  if (found) {
    if (found.private_key_type !== undefined && found.private_key_type !== "ec") {
      ctx.problems.push(`${what} is not an ECDSA key. Delete it in authentik, and the setup makes a new one`);
      return { usable: false };
    }

    ctx.log(`ok: ${what} exists`);
    return { key: found, usable: true };
  }

  await guarded(`create ${what}`, () =>
    ctx.write(`create ${what} (ES256)`, "POST", "/api/v3/crypto/certificatekeypairs/generate/", {
      common_name: name,
      subject_alt_name: "",
      validity_days: KEY_VALIDITY_DAYS,
      alg: "ecdsa",
    }),
  );
  if (!ctx.apply) return { usable: true };
  const made = await guarded(`read ${what}`, () => ctx.find(path, "name", name));
  if (!made) ctx.problems.push(`${what} is missing after it was made`);
  return made ? { key: made, usable: true } : { usable: false };
}

const FLOW_BINDINGS = "/api/v3/flows/bindings/";

/** One stage that the flow must have, and its place in the flow. */
interface FlowStage {
  name: string;
  stage: Json | undefined;
  order: number;
}

/** Binds one stage to the flow, or sets the order of its binding. `bound` holds the bindings that the flow has. */
async function ensureStageBinding(
  ctx: Ctx,
  target: { flow: Json | undefined; flowSlug: string },
  wanted: FlowStage,
  bound: Json[],
): Promise<void> {
  const { flow, flowSlug } = target;
  const { name, stage, order } = wanted;
  const bindings = bound.filter((json) => stage?.pk !== undefined && json.stage === stage.pk);
  const binding = bindings.at(0);
  const what = `bind the stage "${name}" to the flow "${flowSlug}" (order ${order})`;
  if (bindings.length > 1) return;
  else if (binding?.order === order) ctx.log(`ok: the stage "${name}" is in the flow "${flowSlug}"`);
  else if (binding)
    await guarded(what, () => ctx.write(what, "PATCH", `${FLOW_BINDINGS}${String(binding.pk)}/`, { order }));
  else await guarded(what, () => ctx.write(what, "POST", FLOW_BINDINGS, { target: flow?.pk, stage: stage?.pk, order }));
}

/**
 * The prompt stage first, then the passkey. A stage bound twice is left as it is. The checks in `sudochecks.ts` report it,
 * and they report another stage and a policy on the flow or on a stage binding. Authentik caches such policy results, and
 * a denying policy on the prompt binding would drop the page that shows the command.
 */
async function ensureFlowBindings(
  ctx: Ctx,
  flow: Json | undefined,
  flowSlug: string,
  stages: FlowStage[],
): Promise<void> {
  const flowPk = flow?.pk;
  const bound: Json[] =
    flowPk === undefined
      ? []
      : await guarded(`read the stages of the flow "${flowSlug}"`, () => targeting(ctx, FLOW_BINDINGS, flowPk));

  for (const wanted of stages) await ensureStageBinding(ctx, { flow, flowSlug }, wanted, bound);
}

/** Sets back each binding of the admin role group that is not enabled, or that is negated. */
async function repairAdminBindings(ctx: Ctx, settings: Settings, slug: string, admins: Json[]): Promise<void> {
  for (const json of admins) {
    const what = `enable the binding of "${settings.adminGroup}" on "${slug}" and turn off its negate`;
    if (json.enabled !== false && json.negate !== true) ctx.log(`ok: "${settings.adminGroup}" can open "${slug}"`);
    else
      await guarded(what, () =>
        ctx.write(what, "PATCH", `${POLICY_BINDINGS}${String(json.pk)}/`, { enabled: true, negate: false }),
      );
  }
}

/** The problem text for the first object that the admin binding lacks: the application, then the group. */
function missingForBinding(
  settings: Settings,
  slug: string,
  objects: { app?: Json; group?: Json },
): string | undefined {
  if (objects.app?.pk === undefined) return `application not found: ${slug}`;
  if (objects.group?.pk === undefined) return `group not found: ${settings.adminGroup}`;
  return undefined;
}

/** Makes the binding that lets the admin role group open the application. In an apply run it needs both objects. */
async function bindAdminGroup(
  ctx: Ctx,
  settings: Settings,
  slug: string,
  objects: { app?: Json; group?: Json },
): Promise<void> {
  const { app, group } = objects;
  const what = `let "${settings.adminGroup}" open "${slug}"`;

  const missing = ctx.apply ? missingForBinding(settings, slug, objects) : undefined;

  if (missing !== undefined) {
    ctx.problems.push(missing);
    return;
  }

  await guarded(what, () =>
    ctx.write(what, "POST", POLICY_BINDINGS, {
      target: app?.pk,
      group: group?.pk,
      order: 10,
      enabled: true,
      negate: false,
      timeout: 30,
    }),
  );
}

/**
 * Only the admin role group may open the sudo application. Its binding must be enabled and not negated: a negated
 * binding lets in everyone except the admins, and an application without an enabled binding is open to every user.
 * An admin binding in another state is set back. Any other binding is reported by `sudoStructureProblems` and left in place.
 */
async function ensureAdminAccess(ctx: Ctx, settings: Settings, slug: string, app: Json | undefined): Promise<void> {
  const group = await guarded(`read the group "${settings.adminGroup}"`, () =>
    ctx.find("/api/v3/core/groups/?page_size=200", "name", settings.adminGroup),
  );
  const appPk = app?.pk;
  const bound: Json[] =
    appPk === undefined
      ? []
      : await guarded(`read the access of "${slug}"`, () => targeting(ctx, POLICY_BINDINGS, appPk));
  const admins = bound.filter((json) => group?.pk !== undefined && json.group === group.pk);

  await repairAdminBindings(ctx, settings, slug, admins);
  if (admins.length === 0) await bindAdminGroup(ctx, settings, slug, { app, group });
}

/** The public key that authentik publishes for the application. The node install reads the same document. */
async function publishedKey(ctx: Ctx, slug: string): Promise<Jwk | undefined> {
  const reply = await guarded(`read the public key of "${slug}"`, () =>
    ctx.call("GET", `/application/o/${slug}/jwks/`),
  );
  const keys = Array.isArray(reply?.keys) ? (reply.keys as Partial<Record<string, unknown>>[]) : [];
  const signing = keys.filter(
    (key) => key.kty === "EC" && key.crv === "P-256" && (key.use === undefined || key.use === "sig"),
  );
  const [key] = signing;

  if (signing.length !== 1 || typeof key.kid !== "string" || typeof key.x !== "string" || typeof key.y !== "string") {
    ctx.problems.push(`the application "${slug}" does not publish exactly one ES256 key`);
    return undefined;
  }

  // eslint-disable-next-line id-length -- `x` and `y` are the member names that the JWK format defines
  return { kid: key.kid, kty: "EC", crv: "P-256", x: key.x, y: key.y };
}

/**
 * Makes the sudo objects: the key, the passkey stage, the two prompt fields, the validation policy, the prompt stage,
 * the flow, the provider and the application, with access for the admin role group only.
 * It returns the values for the hub and the nodes after `--apply`. A plan returns `undefined`.
 */
export async function ensureSudo(ctx: Ctx, settings: Settings, publicUrl: string): Promise<SudoResult | undefined> {
  const state = { applicationTaken: false };
  const result = await makeSudo(ctx, settings, publicUrl, state);

  // The checks of what must not exist. An application of another provider is not ours, so its bindings are not checked.
  if (!state.applicationTaken)
    ctx.problems.push(
      ...(await guarded("check the sudo objects", () =>
        sudoStructureProblems(ctx, sudoNames(settings.sudoSlug), { adminGroup: settings.adminGroup, plan: !ctx.apply }),
      )),
    );

  return result;
}

type SudoNames = ReturnType<typeof sudoNames>;

const ensurePasskeyStage = (ctx: Ctx, names: SudoNames): Promise<Json | undefined> =>
  ensure(ctx, {
    what: `the stage "${names.passkey}"`,
    path: "/api/v3/stages/authenticator/validate/",
    key: "name",
    value: names.passkey,
    itemPath: byPk("/api/v3/stages/authenticator/validate/"),
    body: {
      name: names.passkey,
      device_classes: ["webauthn"],
      not_configured_action: "deny",
      last_auth_threshold: "seconds=0",
      webauthn_user_verification: "required",
    },
  });

/** The two fields of the prompt stage: the text that shows the request, and the code that the browser sends back. */
async function ensurePromptFields(ctx: Ctx, names: SudoNames): Promise<Pk[]> {
  const prompts = "/api/v3/stages/prompt/prompts/";
  const field = (name: string, body: Record<string, unknown>) =>
    ensure(ctx, {
      what: `the prompt field "${name}"`,
      path: prompts,
      key: "name",
      value: name,
      itemPath: byPk(prompts),
      body: { name, ...body, initial_value_expression: true },
    });
  const show = await field(names.show, {
    field_key: "sudo_display",
    label: "Request",
    type: "static",
    required: false,
    initial_value: SUDO_EXPRESSIONS.show,
    order: 0,
  });
  // The browser must send this value back. A hidden, static or read-only field is filled again from the current plan.
  const check = await field(names.check, {
    field_key: "sudo_check",
    label: "Request code",
    type: "text",
    required: true,
    initial_value: SUDO_EXPRESSIONS.check,
    order: 1,
  });
  return [show?.pk, check?.pk].filter(isPk);
}

/** The prompt stage with its two fields and its validation policy. */
async function ensurePromptStage(ctx: Ctx, names: SudoNames): Promise<Json | undefined> {
  const fields = await ensurePromptFields(ctx, names);
  const policy = await ensure(ctx, {
    what: `the policy "${names.validate}"`,
    path: "/api/v3/policies/expression/",
    key: "name",
    value: names.validate,
    itemPath: byPk("/api/v3/policies/expression/"),
    body: { name: names.validate, expression: SUDO_EXPRESSIONS.validate },
  });
  return ensure(ctx, {
    what: `the stage "${names.prompt}"`,
    path: "/api/v3/stages/prompt/stages/",
    key: "name",
    value: names.prompt,
    itemPath: byPk("/api/v3/stages/prompt/stages/"),
    body: {
      name: names.prompt,
      fields,
      validation_policies: [policy?.pk].filter(isPk),
    },
  });
}

const ensureFlow = (ctx: Ctx, settings: Settings, names: SudoNames): Promise<Json | undefined> =>
  ensure(ctx, {
    what: `the flow "${names.flow}"`,
    path: "/api/v3/flows/instances/",
    key: "slug",
    value: names.flow,
    itemPath: () => `/api/v3/flows/instances/${names.flow}/`,
    body: {
      name: `${settings.sudoSlug} authorization`,
      slug: names.flow,
      title: "Approve sudo",
      designation: "authorization",
      authentication: "require_authenticated",
      policy_engine_mode: "all",
    },
  });

/** The provider of the sudo application. Its key and its flow are the objects that the setup made before. */
async function ensureSudoProvider(
  ctx: Ctx,
  names: SudoNames,
  publicUrl: string,
  made: { key?: Json; flow?: Json },
): Promise<Json | undefined> {
  const invalid = await guarded("read the flow default-provider-invalidation-flow", () =>
    ctx.find("/api/v3/flows/instances/", "slug", "default-provider-invalidation-flow"),
  );
  const openid = await guarded("read the scope mapping openid", () => scopeMappingPk(ctx, "openid"));
  if (!invalid) ctx.problems.push("flow not found: default-provider-invalidation-flow");
  if (!openid) ctx.problems.push("scope mapping not found: openid");
  const redirects: Redirect[] = [{ matching_mode: "strict", url: `${publicUrl}/sudo/callback` }];
  const providers = "/api/v3/providers/oauth2/";
  return ensure(ctx, {
    what: `the provider "${names.provider}"`,
    path: providers,
    key: "name",
    value: names.provider,
    itemPath: byPk(providers),
    body: {
      name: names.provider,
      client_type: "confidential",
      // Exactly the code grant. An empty list fails, and refresh tokens stay off.
      grant_types: ["authorization_code"],
      // `sub` is the username, which the helper compares with its approvers.
      sub_mode: "user_username",
      // The token `iss` is then the issuer that the setup prints and the nodes pin.
      issuer_mode: "per_provider",
      redirect_uris: redirects,
      signing_key: made.key?.pk,
      authorization_flow: made.flow?.pk,
      invalidation_flow: invalid?.pk,
      property_mappings: [openid].filter((pk) => pk !== undefined),
      access_code_validity: "minutes=1",
      access_token_validity: "minutes=5",
      include_claims_in_id_token: true,
    },
    compare: { redirect_uris: (have) => sameRedirects(have, redirects) },
    // The full provider holds the client id and secret, which the hub needs.
    readInFull: true,
  });
}

/**
 * Whether an application with the sudo slug uses another provider, such as the hub login. It is never taken over, and
 * the problem is recorded.
 */
async function reportTakenApplication(ctx: Ctx, names: SudoNames, provider: Json | undefined): Promise<boolean> {
  const existing = await guarded(`read the application "${names.application}"`, () =>
    ctx.find("/api/v3/core/applications/?superuser_full_list=true", "slug", names.application),
  );

  // Authentik sends `null` for an application without a provider. Such an application is linked, as before.
  const linked: unknown = existing?.provider;
  if (linked === undefined || linked === null || linked === provider?.pk) return false;

  ctx.problems.push(
    `the application "${names.application}" exists and uses another provider than "${names.provider}". Choose another --sudo-slug, or remove that application in authentik`,
  );
  return true;
}

/** The client id of the provider. A provider without one is recorded as a problem. */
function providerClientId(ctx: Ctx, names: SudoNames, provider: Json | undefined): string | undefined {
  const clientId = typeof provider?.client_id === "string" ? provider.client_id : undefined;
  if (!clientId) ctx.problems.push(`the provider "${names.provider}" has no client id`);
  return clientId;
}

/** The values for the hub and the nodes: the public key from authentik, and the client of the provider. */
async function sudoResult(ctx: Ctx, names: SudoNames, provider: Json | undefined): Promise<SudoResult | undefined> {
  const jwk = await publishedKey(ctx, names.application);
  const clientId = providerClientId(ctx, names, provider);
  if (!jwk || !clientId) return undefined;
  return {
    issuer: `${ctx.url}/application/o/${names.application}/`,
    clientId,
    ...(typeof provider?.client_secret === "string" ? { clientSecret: provider.client_secret } : {}),
    jwk,
    fingerprint: jwkFingerprint(jwk),
  };
}

async function makeSudo(
  ctx: Ctx,
  settings: Settings,
  publicUrl: string,
  state: { applicationTaken: boolean },
): Promise<SudoResult | undefined> {
  const names = sudoNames(settings.sudoSlug);
  const { key, usable } = await ensureKey(ctx, names.key);
  const passkey = await ensurePasskeyStage(ctx, names);
  const prompt = await ensurePromptStage(ctx, names);
  const flow = await ensureFlow(ctx, settings, names);
  await ensureFlowBindings(ctx, flow, names.flow, [
    { name: names.prompt, stage: prompt, order: 10 },
    { name: names.passkey, stage: passkey, order: 20 },
  ]);

  // A provider on a wrong key would sign tickets that no node accepts, so it stays as it is. The problem is recorded.
  if (!usable) return undefined;
  const provider = await ensureSudoProvider(ctx, names, publicUrl, { key, flow });

  if (await reportTakenApplication(ctx, names, provider)) {
    state.applicationTaken = true;
    return undefined;
  }

  const app = await guarded(`create the application "${names.application}"`, () =>
    ensureApplication(ctx, names.application, names.application, provider),
  );
  await ensureAdminAccess(ctx, settings, names.application, app);
  return ctx.apply ? sudoResult(ctx, names, provider) : undefined;
}
