import { DEFAULTS } from "../../src/authentik/settings";
import { requestUrl } from "../support";

const APPLICATIONS = [DEFAULTS.webApp.slug, DEFAULTS.cliApp.slug];
const PROVIDERS = [DEFAULTS.webApp.provider, DEFAULTS.cliApp.provider];
const OLD_HUB = DEFAULTS.oldHub;

/** One record of the fake: a mapping, a provider, an application, a group or a binding. Each kind uses some of the fields. */
export interface Json {
  pk?: string | number;
  name?: string;
  slug?: string;
  managed?: string;
  expression?: string;
  client_id?: string;
  client_secret?: string;
  client_type?: string;
  signing_key?: string;
  authorization_flow?: string;
  invalidation_flow?: string;
  property_mappings?: string[];
  redirect_uris?: { matching_mode: string; url: string }[] | string;
  policy_engine_mode?: string;
  provider?: string | number;
  attributes?: Record<string, string>;
  users?: unknown[];
  group?: string | number;
  target?: string | number;
  user?: number;
  user_obj?: { username: string };
  order?: number;
  [key: string]: unknown;
}

/** The public key that the fake publishes for the key pair `pk`. */
export const fakeJwk = (pk: string) =>
  // eslint-disable-next-line id-length -- `x` and `y` are the member names that the JWK format defines
  ({ kid: `kid-${pk}`, kty: "EC" as const, crv: "P-256" as const, x: `x-${pk}`, y: `y-${pk}` });

interface FakeOptions {
  providers?: string[];
  apps?: string[];
  newMappingPath?: boolean;
  redirectAsString?: boolean;
  noFlows?: boolean;
  rejectProviders?: boolean;
  /** A write to a path that starts with one of these gets 403, as for a token without admin rights. */
  forbid?: string[];
  /** False: the release blueprint file is not in the watched folder, so a blueprint instance with a path is refused. */
  blueprintFile?: boolean;
  /** True: authentik has already made an instance for the release file, with no context. */
  autoInstance?: boolean;
  /**
   * The worker runs an apply only on the Nth read of the instance after the apply call (default 0: at once).
   * `Infinity` is a worker that never runs.
   */
  applyAfterReads?: number;
}

interface Call {
  method: string;
  path: string;
  body?: Json;
  auth?: string | null;
}

interface Grant {
  role: string;
  model: string;
  object_pk: string;
  permission: string;
  global: boolean;
}

/** Everything that the fake remembers. The route handlers read and change it. */
interface FakeState {
  opts: FakeOptions;
  mappings: Json[];
  providers: Json[];
  groups: Json[];
  users: Json[];
  apps: Json[];
  bindings: Json[];
  managed: Json[];
  keys: Json[];
  flows: Json[];
  /** Objects that the API lists, creates and changes by pk in the same way. Each list filters by name and target. */
  collections: Record<string, Json[]>;
  tokens: Json[];
  grants: Grant[];
  calls: Call[];
  /** Applies that the worker has not run yet, by instance: the number of reads that still show the old result. */
  pendingApplies: Map<Json, { reads: number }>;
  nextCounter: () => number;
  nextUuid: () => string;
  nextProviderPk: () => number;
  nextUserPk: () => number;
}

/** One request, parsed once. */
interface FakeRequest {
  method: string;
  path: string;
  search: string;
  params: URLSearchParams;
  /** The body as it was sent, if there was one. */
  sent?: Json;
  /** The body, empty when none was sent. */
  body: Json;
  headers: Headers;
}

type PathMatcher = (path: string) => string[] | undefined;

/** A route answers with a response, or with `undefined` to let the next route try. Without `methods` it takes every method. */
interface Route {
  methods?: readonly string[];
  path: PathMatcher;
  handle: (request: FakeRequest, match: string[]) => Response | undefined;
}

const ROLES = "/api/v3/rbac/roles/";
const BLUEPRINTS = "/api/v3/managed/blueprints/";
const FLOW_BINDINGS = "/api/v3/flows/bindings/";
const PROVIDER_BASE = "/api/v3/providers/oauth2/";
const FLOW_BASE = "/api/v3/flows/instances/";
const APPLICATION_BASE = "/api/v3/core/applications/";
const GROUP_BASE = "/api/v3/core/groups/";
const BINDING_BASE = "/api/v3/policies/bindings/";

// The models of the objects that a view token reads. Authentik shows such a caller only the objects that its roles may view.
const VIEW_MODELS: Record<string, string> = {
  "/api/v3/flows/instances/": "authentik_flows.flow",
  "/api/v3/flows/bindings/": "authentik_flows.flowstagebinding",
  "/api/v3/policies/bindings/": "authentik_policies.policybinding",
  "/api/v3/core/applications/": "authentik_core.application",
  "/api/v3/core/groups/": "authentik_core.group",
  "/api/v3/stages/authenticator/validate/": "authentik_stages_authenticator_validate.authenticatorvalidatestage",
  "/api/v3/stages/prompt/prompts/": "authentik_stages_prompt.prompt",
  "/api/v3/stages/prompt/stages/": "authentik_stages_prompt.promptstage",
  "/api/v3/policies/expression/": "authentik_policies_expression.expressionpolicy",
  "/api/v3/managed/blueprints/": "authentik_blueprints.blueprintinstance",
};

const exact =
  (expected: string): PathMatcher =>
  (path) =>
    path === expected ? [] : undefined;
const pattern =
  (regex: RegExp): PathMatcher =>
  (path) =>
    regex.exec(path) ?? undefined;
const under =
  (prefix: string): PathMatcher =>
  (path) =>
    path.startsWith(prefix) ? [] : undefined;

const reply = (status: number, data?: unknown) =>
  new Response(data === undefined ? "" : JSON.stringify(data), { status });

const list = (items: Json[], searchParams: URLSearchParams, key: string) => ({
  results: items.filter((json) => !searchParams.has(key) || json[key] === searchParams.get(key)),
});

const listBy = (items: Json[], searchParams: URLSearchParams, names: string[]) => ({
  results: items.filter((json) => names.every((key) => !searchParams.has(key) || json[key] === searchParams.get(key))),
});

const bearerOf = (headers: Headers) => headers.get("authorization")?.replace(/^Bearer /, "");

/** A list whose items have the address `base` + their `key` + `/`. */
interface ItemList {
  items: Json[];
  base: string;
  key: "pk" | "slug";
}

/** A route for one item of a list, found by its address. Without such an item the route lets the next one try. */
const onItem = (
  method: string,
  { items, base, key }: ItemList,
  handle: (found: Json, request: FakeRequest) => Response,
): Route => ({
  methods: [method],
  path: under(base),
  handle: (request) => {
    const found = items.find((json) => request.path === `${base}${String(json[key])}/`);
    return found ? handle(found, request) : undefined;
  },
});

const patchItem = (found: Json, request: FakeRequest) => reply(200, Object.assign(found, request.body));
const deleteFrom = (items: Json[]) => (found: Json) => (items.splice(items.indexOf(found), 1), reply(204));

const createIn =
  (items: Json[], defaults: () => Json = () => ({})) =>
  (request: FakeRequest) => {
    const entry = { ...defaults(), ...request.body };
    items.push(entry);
    return reply(201, entry);
  };

/** As in authentik: the apply reads the file with the context. The release file needs `public_url`. */
function settleApply(state: FakeState, instance: Json) {
  const context = (instance.context ?? {}) as Json;
  const good = typeof context.public_url === "string" && context.public_url !== "";
  const stamp = { last_applied: `fake-time-${state.nextCounter()}` };
  Object.assign(
    instance,
    good ? { status: "successful", last_applied_hash: "fake-sha512", ...stamp } : { status: "error", ...stamp },
  );
}

function addUserToRole(state: FakeState, request: FakeRequest, roleId: string | undefined) {
  const role = state.collections[ROLES].find((json) => json.pk === roleId);
  if (!role) return undefined;
  const members = role.users ?? [];
  role.users = [...members, request.body.pk];
  const member = state.users.find((json) => json.pk === request.body.pk);
  if (member) member.roles = [...((member.roles as unknown[] | undefined) ?? []), role.pk];
  return reply(204);
}

function createServiceAccount(state: FakeState, request: FakeRequest) {
  const pk = state.nextUserPk();
  state.users.push({ pk, username: String(request.body.name), type: "service_account" });
  // This token is an app password. It does not work for the API.
  return reply(200, { username: request.body.name, token: "app-password", user_uid: `uid-${pk}`, user_pk: pk });
}

function createToken(state: FakeState, request: FakeRequest) {
  const entry = { pk: state.nextUuid(), key: `key-${state.tokens.length + 1}`, ...request.body };
  state.tokens.push(entry);
  return reply(201, { ...entry, key: undefined });
}

function viewTokenKey(state: FakeState, identifier: string | undefined) {
  const keyed = state.tokens.find((json) => json.identifier === identifier);
  return keyed ? reply(200, { key: keyed.key }) : undefined;
}

function recordGrants(state: FakeState, request: FakeRequest, role: string) {
  for (const permission of request.body.permissions as string[]) {
    // No model and no object: a right on the whole model, such as `authentik_flows.view_flowstagebinding`.
    const [appLabel, codename] = permission.split(".");
    const whole = request.body.model === undefined;
    state.grants.push({
      role,
      model: whole ? `${appLabel}.${codename.replace(/^view_/, "")}` : String(request.body.model),
      object_pk: whole ? "" : String(request.body.object_pk),
      permission,
      global: whole,
    });
  }

  return reply(204);
}

function listAssignedByRoles(state: FakeState, request: FakeRequest) {
  const whole = !request.params.has("object_pk");
  const found = state.grants.filter(
    (grant) =>
      grant.model === request.params.get("model") &&
      grant.global === whole &&
      (whole || grant.object_pk === request.params.get("object_pk")),
  );
  const roles = [...new Set(found.map((grant) => grant.role))];
  return reply(200, {
    results: roles.map((roleId) => ({
      role_pk: roleId,
      [whole ? "model_permissions" : "object_permissions"]: found
        .filter((grant) => grant.role === roleId)
        .map((grant) => ({ codename: grant.permission.split(".")[1] })),
    })),
  });
}

function listRolePermissions(state: FakeState, request: FakeRequest) {
  const wanted = request.params.get("role");
  return reply(200, {
    results: state.grants
      .filter((grant) => grant.global && grant.role === wanted)
      .map((grant) => ({ codename: grant.permission.split(".")[1] })),
  });
}

/** The caller as authentik shows it: `{ user: { ..., is_superuser } }`. An unknown token is the admin. */
function describeCaller(state: FakeState, request: FakeRequest) {
  const bearer = bearerOf(request.headers);
  const owner = state.users.find((json) => json.pk === state.tokens.find((entry) => entry.key === bearer)?.user);
  return reply(200, {
    user: owner ? { is_superuser: false, ...owner } : { pk: 1, username: "akadmin", is_superuser: true },
  });
}

function accessRoutes(state: FakeState): Route[] {
  return [
    {
      methods: ["POST"],
      path: pattern(/^\/api\/v3\/rbac\/roles\/([^/]+)\/add_user\/$/),
      handle: (request, match) => addUserToRole(state, request, match[1]),
    },
    {
      methods: ["POST"],
      path: exact("/api/v3/core/users/service_account/"),
      handle: (request) => createServiceAccount(state, request),
    },
    {
      methods: ["GET"],
      path: exact("/api/v3/core/tokens/"),
      handle: (request) => reply(200, list(state.tokens, request.params, "identifier")),
    },
    { methods: ["POST"], path: exact("/api/v3/core/tokens/"), handle: (request) => createToken(state, request) },
    {
      methods: ["GET"],
      path: pattern(/^\/api\/v3\/core\/tokens\/([^/]+)\/view_key\/$/),
      handle: (_request, match) => viewTokenKey(state, match[1]),
    },
    {
      methods: ["POST"],
      path: pattern(/^\/api\/v3\/rbac\/permissions\/assigned_by_roles\/([^/]+)\/assign\/$/),
      handle: (request, match) => recordGrants(state, request, match[1]),
    },
    {
      methods: ["GET"],
      path: exact("/api/v3/rbac/permissions/assigned_by_roles/"),
      handle: (request) => listAssignedByRoles(state, request),
    },
    {
      methods: ["GET"],
      path: exact("/api/v3/rbac/permissions/"),
      handle: (request) => listRolePermissions(state, request),
    },
    { methods: ["GET"], path: exact("/api/v3/core/users/me/"), handle: (request) => describeCaller(state, request) },
  ];
}

/** The worker applies later: the result shows on the Nth read after the apply call. */
function readCollectionItem(state: FakeState, found: Json) {
  const waiting = state.pendingApplies.get(found);

  if (waiting !== undefined && --waiting.reads <= 0) {
    state.pendingApplies.delete(found);
    settleApply(state, found);
  }

  return reply(200, found);
}

/** Authentik answers at once and a worker task does the apply. `applyAfterReads` delays the result. */
function applyBlueprint(state: FakeState, applied: Json) {
  const reads = state.opts.applyAfterReads ?? 0;

  if (reads > 0) state.pendingApplies.set(applied, { reads });
  else settleApply(state, applied);

  return reply(200, applied);
}

/** A write with a path to a file that is not in the watched folder. */
function rejectMissingBlueprintFile(state: FakeState, request: FakeRequest) {
  return request.body.path !== undefined && state.opts.blueprintFile === false
    ? reply(400, { path: ["Blueprint file does not exist"] })
    : undefined;
}

/** The real serializer needs a path or a content, also on a PATCH (authentik 2026.8.4). */
function rejectEmptyBlueprint(request: FakeRequest) {
  return !request.path.endsWith("/apply/") && request.body.path === undefined && request.body.content === undefined
    ? reply(400, { non_field_errors: ["Either path or content must be set."] })
    : undefined;
}

function blueprintRoutes(state: FakeState): Route[] {
  const items = state.collections[BLUEPRINTS];
  return [
    {
      methods: ["POST", "PATCH"],
      path: under(BLUEPRINTS),
      handle: (request) => rejectMissingBlueprintFile(state, request),
    },
    { methods: ["POST", "PATCH"], path: under(BLUEPRINTS), handle: (request) => rejectEmptyBlueprint(request) },
    {
      methods: ["POST"],
      path: under(BLUEPRINTS),
      handle: (request) => {
        const applied = items.find((json) => request.path === `${BLUEPRINTS}${String(json.pk)}/apply/`);
        return applied ? applyBlueprint(state, applied) : undefined;
      },
    },
    // `last_applied` is `auto_now` in authentik: each save of the instance moves it.
    onItem("PATCH", { items, base: BLUEPRINTS, key: "pk" }, (found, request) =>
      reply(200, Object.assign(found, request.body, { last_applied: `fake-time-${state.nextCounter()}` })),
    ),
  ];
}

/** The routes that every list in `collections` has: list, create, read and change. */
function collectionRoutes(state: FakeState, collection: string): Route[] {
  const items = state.collections[collection];
  return [
    {
      methods: ["GET"],
      path: exact(collection),
      handle: (request) => reply(200, listBy(items, request.params, ["name", "target"])),
    },
    {
      methods: ["POST"],
      path: exact(collection),
      // A flow stage binding has its own pk. Its policies bind to the id of its policy binding model, as in authentik.
      handle: (request) => {
        const pointer = collection === FLOW_BINDINGS ? { policybindingmodel_ptr_id: state.nextUuid() } : {};
        return createIn(items, () => ({ pk: state.nextUuid(), ...pointer }))(request);
      },
    },
    onItem("GET", { items, base: collection, key: "pk" }, (found) => readCollectionItem(state, found)),
    onItem("PATCH", { items, base: collection, key: "pk" }, patchItem),
  ];
}

function allCollectionRoutes(state: FakeState): Route[] {
  return [...blueprintRoutes(state), ...Object.keys(state.collections).flatMap((key) => collectionRoutes(state, key))];
}

function generateKeyPair(state: FakeState, request: FakeRequest) {
  const pk = state.nextUuid();
  const entry: Json = {
    pk,
    name: String(request.body.common_name),
    private_key_type: request.body.alg === "ecdsa" ? "ec" : "rsa",
    jwk: fakeJwk(pk),
  };
  state.keys.push(entry);
  return reply(200, { pk, name: entry.name });
}

function publishJwks(state: FakeState, slug: string | undefined) {
  const app = state.apps.find((json) => json.slug === slug);
  const provider = state.providers.find((json) => app && json.pk === app.provider);
  const key = state.keys.find((json) => provider && json.pk === provider.signing_key);
  const jwk = key?.jwk as Json | undefined;
  return reply(200, { keys: jwk ? [{ ...jwk, alg: "ES256", use: "sig" }] : [] });
}

function keyRoutes(state: FakeState): Route[] {
  return [
    {
      methods: ["POST"],
      path: exact("/api/v3/crypto/certificatekeypairs/generate/"),
      handle: (request) => generateKeyPair(state, request),
    },
    {
      methods: ["GET"],
      path: pattern(/^\/application\/o\/([^/]+)\/jwks\/$/),
      handle: (_request, match) => publishJwks(state, match[1]),
    },
    // The fake keeps the order of the list. It ignores `has_key` and `ordering`.
    {
      methods: ["GET"],
      path: exact("/api/v3/crypto/certificatekeypairs/"),
      handle: (request) => reply(200, list(state.keys, request.params, "name")),
    },
  ];
}

function mappingRoutes(state: FakeState): Route[] {
  const mapBase =
    state.opts.newMappingPath === false
      ? "/api/v3/propertymappings/scope/"
      : "/api/v3/propertymappings/provider/scope/";
  return [
    {
      path: under("/api/v3/propertymappings/"),
      handle: (request) => (request.path.startsWith(mapBase) ? undefined : reply(404, { detail: "not found" })),
    },
    {
      methods: ["GET"],
      path: exact(mapBase),
      handle: (request) =>
        request.params.has("managed")
          ? reply(200, list(state.managed, request.params, "managed"))
          : reply(200, list(state.mappings, request.params, "name")),
    },
    {
      methods: ["POST"],
      path: exact(mapBase),
      handle: createIn(state.mappings, () => ({ pk: state.nextUuid() })),
    },
    onItem("PATCH", { items: state.mappings, base: mapBase, key: "pk" }, patchItem),
  ];
}

function createProvider(state: FakeState, request: FakeRequest) {
  if (state.opts.rejectProviders) return reply(400, { name: ["bad name"] });
  if (state.opts.redirectAsString && Array.isArray(request.body.redirect_uris))
    return reply(400, { redirect_uris: ["Not a valid string."] });
  const pk = state.nextProviderPk();
  const made = {
    pk,
    client_id: `cid-${pk}`,
    ...(request.body.client_type === "confidential" ? { client_secret: `fake-secret-${pk}` } : {}),
    ...request.body,
  };
  state.providers.push(made);
  return reply(201, made);
}

function providerRoutes(state: FakeState): Route[] {
  const providerList: ItemList = { items: state.providers, base: PROVIDER_BASE, key: "pk" };
  return [
    {
      methods: ["GET"],
      path: exact(PROVIDER_BASE),
      handle: (request) => reply(200, list(state.providers, request.params, "name")),
    },
    { methods: ["POST"], path: exact(PROVIDER_BASE), handle: (request) => createProvider(state, request) },
    onItem("GET", providerList, (found) => reply(200, found)),
    onItem("PATCH", providerList, patchItem),
    onItem("DELETE", providerList, deleteFrom(state.providers)),
  ];
}

function flowRoutes(state: FakeState): Route[] {
  return [
    {
      methods: ["GET"],
      path: exact(FLOW_BASE),
      handle: (request) => reply(200, list(state.flows, request.params, "slug")),
    },
    {
      methods: ["POST"],
      path: exact(FLOW_BASE),
      handle: createIn(state.flows, () => ({ pk: state.nextUuid(), policybindingmodel_ptr_id: state.nextUuid() })),
    },
    onItem("PATCH", { items: state.flows, base: FLOW_BASE, key: "slug" }, patchItem),
  ];
}

function applicationRoutes(state: FakeState): Route[] {
  const applicationList: ItemList = { items: state.apps, base: APPLICATION_BASE, key: "slug" };
  return [
    {
      methods: ["POST"],
      path: exact(APPLICATION_BASE),
      handle: createIn(state.apps, () => ({ pk: state.nextUuid() })),
    },
    {
      methods: ["GET"],
      path: exact(APPLICATION_BASE),
      handle: (request) => reply(200, list(state.apps, request.params, "slug")),
    },
    onItem("GET", applicationList, (found) => reply(200, found)),
    onItem("PATCH", applicationList, patchItem),
    onItem("DELETE", applicationList, deleteFrom(state.apps)),
  ];
}

function groupRoutes(state: FakeState): Route[] {
  const inGroup = (request: FakeRequest) =>
    state.groups.find((json) => request.path.startsWith(`${GROUP_BASE}${String(json.pk)}/`));
  return [
    {
      methods: ["GET"],
      path: exact(GROUP_BASE),
      handle: (request) => reply(200, list(state.groups, request.params, "name")),
    },
    {
      methods: ["POST"],
      path: exact(GROUP_BASE),
      handle: createIn(state.groups, () => ({ pk: state.nextUuid(), users: [] })),
    },
    {
      methods: ["PATCH"],
      path: under(GROUP_BASE),
      handle: (request) => {
        const group = inGroup(request);
        return group ? patchItem(group, request) : undefined;
      },
    },
    {
      methods: ["POST"],
      path: under(GROUP_BASE),
      handle: (request) => {
        const group = inGroup(request);
        if (!group || !request.path.endsWith("/add_user/")) return undefined;
        group.users?.push(request.body.pk);
        return reply(204);
      },
    },
  ];
}

/**
 * Authentik 2026.8.4 refuses a target that is not the id of a policy binding model: an application pk, or the
 * `policybindingmodel_ptr_id` of a flow or a flow stage binding. The pk of a flow or a stage binding gets 400.
 */
function listPolicyBindings(state: FakeState, request: FakeRequest) {
  const policyTargets = new Set<unknown>([
    ...state.apps.map((json) => json.pk),
    ...[...state.flows, ...state.collections[FLOW_BINDINGS]].map((json) => json.policybindingmodel_ptr_id),
  ]);
  const target = request.params.get("target");
  if (target !== null && !policyTargets.has(target))
    return reply(400, { target: ["Select a valid choice. That choice is not one of the available choices."] });
  return reply(200, {
    results: state.bindings.filter((json) => target === null || json.target === target),
  });
}

function policyBindingRoutes(state: FakeState): Route[] {
  return [
    {
      methods: ["GET"],
      path: exact(BINDING_BASE),
      handle: (request) => listPolicyBindings(state, request),
    },
    {
      methods: ["POST"],
      path: exact(BINDING_BASE),
      handle: createIn(state.bindings, () => ({ pk: state.nextUuid() })),
    },
    onItem("PATCH", { items: state.bindings, base: BINDING_BASE, key: "pk" }, patchItem),
  ];
}

function userRoutes(state: FakeState): Route[] {
  return [
    {
      methods: ["GET"],
      path: pattern(/^\/api\/v3\/core\/users\/(\d+)\/$/),
      handle: (_request, match) => {
        const account = state.users.find((json) => String(json.pk) === match[1]);
        return account ? reply(200, account) : undefined;
      },
    },
    {
      methods: ["GET"],
      path: exact("/api/v3/core/users/"),
      handle: (request) => reply(200, list(state.users, request.params, "username")),
    },
  ];
}

/** Every route of the fake, in the order in which they are tried. */
function allRoutes(state: FakeState): Route[] {
  return [
    ...accessRoutes(state),
    ...allCollectionRoutes(state),
    ...keyRoutes(state),
    ...mappingRoutes(state),
    ...providerRoutes(state),
    ...flowRoutes(state),
    ...applicationRoutes(state),
    ...groupRoutes(state),
    ...policyBindingRoutes(state),
    ...userRoutes(state),
  ];
}

function dispatch(routes: Route[], request: FakeRequest) {
  for (const route of routes) {
    const match = route.path(request.path);
    if (!match || (route.methods && !route.methods.includes(request.method))) continue;
    const response = route.handle(request, match);
    if (response) return response;
  }

  return reply(404, { detail: `no route ${request.method} ${request.path}` });
}

function createState(opts: FakeOptions): FakeState {
  let id = 0;
  let providerPk = 100;
  let userPk = 200;
  const nextUuid = () => `00000000-0000-0000-0000-${String(++id).padStart(12, "0")}`;
  const collections: Record<string, Json[]> = {
    "/api/v3/stages/authenticator/validate/": [],
    "/api/v3/stages/prompt/prompts/": [],
    "/api/v3/stages/prompt/stages/": [],
    "/api/v3/policies/expression/": [],
    [FLOW_BINDINGS]: [],
    [BLUEPRINTS]: [],
    [ROLES]: [],
  };
  if (opts.autoInstance)
    // Authentik makes this instance itself when the release file lands in the watched folder. It has no context.
    collections[BLUEPRINTS].push({
      pk: nextUuid(),
      name: "claude-rc-launcher sudo approval",
      path: "claude-rc/sudo.yaml",
      context: {},
      enabled: true,
      status: "error",
    });

  return {
    opts,
    mappings: [],
    providers: (opts.providers ?? [...PROVIDERS, OLD_HUB.provider]).map((name, index) => ({
      pk: 20 + index,
      name,
      property_mappings: ["existing-mapping"],
    })),
    groups: [],
    users: [{ pk: 7, username: "kir" }],
    apps: (opts.apps ?? [...APPLICATIONS, OLD_HUB.application]).map((slug, index) => ({
      slug,
      pk: `app-${index}`,
      policy_engine_mode: "any",
    })),
    bindings: [],
    managed: ["openid", "email", "profile", "offline_access"].map((count) => ({
      pk: `managed-${count}`,
      name: count,
      managed: `goauthentik.io/providers/oauth2/scope-${count}`,
    })),
    keys: [{ pk: "key-1", name: "authentik Self-signed Certificate", private_key_type: "rsa" }],
    flows: opts.noFlows
      ? []
      : ["default-provider-authorization-implicit-consent", "default-provider-invalidation-flow"].map((slug) => ({
          slug,
          pk: `flow-${slug}`,
          policybindingmodel_ptr_id: `pbm-${slug}`,
        })),
    collections,
    tokens: [],
    grants: [],
    calls: [],
    pendingApplies: new Map(),
    nextCounter: () => ++id,
    nextUuid,
    nextProviderPk: () => ++providerPk,
    nextUserPk: () => ++userPk,
  };
}

/** The roles of the token's account. The assignment of rights is read from the grants of those roles. */
function viewerFilter(state: FakeState, token: Json, model: string) {
  const roleIds = state.collections[ROLES].filter((json) => json.users?.includes(token.user)).map((json) => json.pk);
  const permission = `view_${model.split(".")[1]}`;
  return (json: Json) =>
    state.grants.some(
      (grant) =>
        roleIds.includes(grant.role) &&
        grant.model === model &&
        grant.permission.endsWith(`.${permission}`) &&
        (grant.global || grant.object_pk === String(json.pk)),
    );
}

async function restrictToViewer(state: FakeState, response: Response, path: string, token: Json) {
  const prefix = Object.keys(VIEW_MODELS).find((candidate) => path.startsWith(candidate));
  if (!prefix) return response;

  const visible = viewerFilter(state, token, VIEW_MODELS[prefix]);
  const data = (await response.json()) as Json;

  if (Array.isArray(data.results))
    return new Response(JSON.stringify({ ...data, results: data.results.filter(visible) }), { status: 200 });
  return visible(data)
    ? new Response(JSON.stringify(data), { status: 200 })
    : new Response(JSON.stringify({ detail: "Not found." }), { status: 404 });
}

function parseRequest(input: string | URL | Request, init?: RequestInit): FakeRequest {
  const url = new URL(requestUrl(input));
  const sent = init?.body ? (JSON.parse(init.body as string) as Json) : undefined;
  return {
    method: init?.method ?? "GET",
    path: url.pathname,
    search: url.search,
    params: url.searchParams,
    sent,
    body: sent ?? {},
    headers: new Headers(init?.headers),
  };
}

/** The call as the tests read it from `calls`. */
const toCall = (request: FakeRequest): Call => ({
  method: request.method,
  path: request.path + request.search,
  ...(request.sent ? { body: request.sent } : {}),
  auth: request.headers.get("authorization"),
});

/** Keeps the request in `calls` and lets the routes answer it. */
function handleRequest(state: FakeState, routes: Route[], request: FakeRequest) {
  state.calls.push(toCall(request));
  if (request.method !== "GET" && state.opts.forbid?.some((prefix) => request.path.startsWith(prefix)))
    return reply(403, { detail: "You do not have permission to perform this action." });
  return dispatch(routes, request);
}

/** A small in-memory authentik: only the routes that the script uses. */
export function fakeAuthentik(opts: FakeOptions = {}) {
  const state = createState(opts);
  const routes = allRoutes(state);
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = parseRequest(input, init);
    const response = handleRequest(state, routes, request);
    const bearer = bearerOf(request.headers);
    const token = state.tokens.find((json) => json.key === bearer);
    if (!token || response.status !== 200 || request.method !== "GET") return response;

    return restrictToViewer(state, response, request.path, token);
  }) as unknown as typeof globalThis.fetch;
  return {
    fetch,
    mappings: state.mappings,
    providers: state.providers,
    groups: state.groups,
    apps: state.apps,
    bindings: state.bindings,
    keys: state.keys,
    flows: state.flows,
    collections: state.collections,
    users: state.users,
    tokens: state.tokens,
    grants: state.grants,
    calls: state.calls,
    writes: () => state.calls.filter((call) => call.method !== "GET"),
  };
}
