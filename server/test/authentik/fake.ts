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

/** A small in-memory authentik: only the routes that the script uses. */
export function fakeAuthentik(
  opts: {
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
  } = {},
) {
  let id = 0;
  const uuid = () => `00000000-0000-0000-0000-${String(++id).padStart(12, "0")}`;
  const mappings: Json[] = [];
  const providers: Json[] = (opts.providers ?? [...PROVIDERS, OLD_HUB.provider]).map((name, index) => ({
    pk: 20 + index,
    name,
    property_mappings: ["existing-mapping"],
  }));
  const groups: Json[] = [];
  const users: Json[] = [{ pk: 7, username: "kir" }];
  const apps: Json[] = (opts.apps ?? [...APPLICATIONS, OLD_HUB.application]).map((slug, index) => ({
    slug,
    pk: `app-${index}`,
    policy_engine_mode: "any",
  }));
  const bindings: Json[] = [];
  const managed: Json[] = ["openid", "email", "profile", "offline_access"].map((count) => ({
    pk: `managed-${count}`,
    name: count,
    managed: `goauthentik.io/providers/oauth2/scope-${count}`,
  }));
  let providerPk = 100;
  const calls: { method: string; path: string; body?: Json; auth?: string | null }[] = [];
  const keys: Json[] = [{ pk: "key-1", name: "authentik Self-signed Certificate", private_key_type: "rsa" }];
  const flows: Json[] = opts.noFlows
    ? []
    : ["default-provider-authorization-implicit-consent", "default-provider-invalidation-flow"].map((slug) => ({
        slug,
        pk: `flow-${slug}`,
        policybindingmodel_ptr_id: `pbm-${slug}`,
      }));
  // Objects that the API lists, creates and changes by pk in the same way. Each list filters by name and target.
  const collections: Record<string, Json[]> = {
    "/api/v3/stages/authenticator/validate/": [],
    "/api/v3/stages/prompt/prompts/": [],
    "/api/v3/stages/prompt/stages/": [],
    "/api/v3/policies/expression/": [],
    "/api/v3/flows/bindings/": [],
    "/api/v3/managed/blueprints/": [],
    "/api/v3/rbac/roles/": [],
  };
  // The service account, its tokens and the object permissions of the roles.
  const tokens: Json[] = [];
  const grants: { role: string; model: string; object_pk: string; permission: string; global: boolean }[] = [];
  let userPk = 200;
  if (opts.autoInstance)
    // Authentik makes this instance itself when the release file lands in the watched folder. It has no context.
    collections["/api/v3/managed/blueprints/"].push({
      pk: uuid(),
      name: "claude-rc-launcher sudo approval",
      path: "claude-rc/sudo.yaml",
      context: {},
      enabled: true,
      status: "error",
    });

  const list = (items: Json[], searchParams: URLSearchParams, key: string) => ({
    results: items.filter((json) => !searchParams.has(key) || json[key] === searchParams.get(key)),
  });
  const listBy = (items: Json[], searchParams: URLSearchParams, names: string[]) => ({
    results: items.filter((json) =>
      names.every((key) => !searchParams.has(key) || json[key] === searchParams.get(key)),
    ),
  });
  // Applies that the worker has not run yet, by instance: the number of reads that still show the old result.
  const pendingApplies = new Map<Json, { reads: number }>();

  const settleApply = (instance: Json) => {
    // As in authentik: the apply reads the file with the context. The release file needs `public_url`.
    const context = (instance.context ?? {}) as Json;
    const good = typeof context.public_url === "string" && context.public_url !== "";
    const stamp = { last_applied: `fake-time-${++id}` };
    Object.assign(
      instance,
      good ? { status: "successful", last_applied_hash: "fake-sha512", ...stamp } : { status: "error", ...stamp },
    );
  };

  const handle = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(requestUrl(input));
    const method = init?.method ?? "GET";
    const sent = init?.body ? (JSON.parse(init.body as string) as Json) : undefined;
    const body: Json = sent ?? {};
    calls.push({
      method,
      path: url.pathname + url.search,
      ...(sent ? { body: sent } : {}),
      auth: new Headers(init?.headers).get("authorization"),
    });
    const out = (status: number, data?: unknown) =>
      new Response(data === undefined ? "" : JSON.stringify(data), { status });
    const item = url.pathname;
    if (method !== "GET" && opts.forbid?.some((prefix) => item.startsWith(prefix)))
      return Promise.resolve(out(403, { detail: "You do not have permission to perform this action." }));
    const addUser = /^\/api\/v3\/rbac\/roles\/([^/]+)\/add_user\/$/.exec(item);
    const role = addUser ? collections["/api/v3/rbac/roles/"].find((json) => json.pk === addUser[1]) : undefined;

    if (role && method === "POST") {
      const members = role.users ?? [];
      role.users = [...members, body.pk];
      const member = users.find((json) => json.pk === body.pk);
      if (member) member.roles = [...((member.roles as unknown[] | undefined) ?? []), role.pk];
      return Promise.resolve(out(204));
    }

    if (item === "/api/v3/core/users/service_account/" && method === "POST") {
      const pk = ++userPk;
      users.push({ pk, username: String(body.name), type: "service_account" });
      // This token is an app password. It does not work for the API.
      return Promise.resolve(
        out(200, { username: body.name, token: "app-password", user_uid: `uid-${pk}`, user_pk: pk }),
      );
    }

    if (item === "/api/v3/core/tokens/" && method === "GET")
      return Promise.resolve(out(200, list(tokens, url.searchParams, "identifier")));

    if (item === "/api/v3/core/tokens/" && method === "POST") {
      const entry = { pk: uuid(), key: `key-${tokens.length + 1}`, ...body };
      tokens.push(entry);
      return Promise.resolve(out(201, { ...entry, key: undefined }));
    }

    const viewKey = /^\/api\/v3\/core\/tokens\/([^/]+)\/view_key\/$/.exec(item);
    const keyed = viewKey ? tokens.find((json) => json.identifier === viewKey[1]) : undefined;
    if (keyed && method === "GET") return Promise.resolve(out(200, { key: keyed.key }));

    const assign = /^\/api\/v3\/rbac\/permissions\/assigned_by_roles\/([^/]+)\/assign\/$/.exec(item);

    if (assign && method === "POST") {
      for (const permission of body.permissions as string[]) {
        // No model and no object: a right on the whole model, such as `authentik_flows.view_flowstagebinding`.
        const [appLabel, codename] = permission.split(".");
        const whole = body.model === undefined;
        grants.push({
          role: assign[1],
          model: whole ? `${appLabel}.${codename.replace(/^view_/, "")}` : String(body.model),
          object_pk: whole ? "" : String(body.object_pk),
          permission,
          global: whole,
        });
      }

      return Promise.resolve(out(204));
    }

    if (item === "/api/v3/rbac/permissions/assigned_by_roles/" && method === "GET") {
      const whole = !url.searchParams.has("object_pk");
      const found = grants.filter(
        (grant) =>
          grant.model === url.searchParams.get("model") &&
          grant.global === whole &&
          (whole || grant.object_pk === url.searchParams.get("object_pk")),
      );
      const roles = [...new Set(found.map((grant) => grant.role))];
      return Promise.resolve(
        out(200, {
          results: roles.map((roleId) => ({
            role_pk: roleId,
            [whole ? "model_permissions" : "object_permissions"]: found
              .filter((grant) => grant.role === roleId)
              .map((grant) => ({ codename: grant.permission.split(".")[1] })),
          })),
        }),
      );
    }

    const collection = Object.keys(collections).find((prefix) => item.startsWith(prefix));

    if (collection) {
      const items = collections[collection];
      if (
        collection === "/api/v3/managed/blueprints/" &&
        (method === "POST" || method === "PATCH") &&
        body.path !== undefined &&
        opts.blueprintFile === false
      )
        return Promise.resolve(out(400, { path: ["Blueprint file does not exist"] }));
      // The real serializer needs a path or a content, also on a PATCH (authentik 2026.8.4).
      if (
        collection === "/api/v3/managed/blueprints/" &&
        (method === "POST" || method === "PATCH") &&
        !item.endsWith("/apply/") &&
        body.path === undefined &&
        body.content === undefined
      )
        return Promise.resolve(out(400, { non_field_errors: ["Either path or content must be set."] }));
      if (item === collection && method === "GET")
        return Promise.resolve(out(200, listBy(items, url.searchParams, ["name", "target"])));

      if (item === collection && method === "POST") {
        // A flow stage binding has its own pk. Its policies bind to the id of its policy binding model, as in authentik.
        const pointer = collection === "/api/v3/flows/bindings/" ? { policybindingmodel_ptr_id: uuid() } : {};
        const entry = { pk: uuid(), ...pointer, ...body };
        items.push(entry);
        return Promise.resolve(out(201, entry));
      }

      const found = items.find((json) => item === `${collection}${json.pk}/`);

      if (found && method === "GET") {
        // The worker applies later: the result shows on the Nth read after the apply call.
        const waiting = pendingApplies.get(found);

        if (waiting !== undefined && --waiting.reads <= 0) {
          pendingApplies.delete(found);
          settleApply(found);
        }

        return Promise.resolve(out(200, found));
      }

      const applied =
        collection === "/api/v3/managed/blueprints/" && method === "POST"
          ? items.find((json) => item === `${collection}${json.pk}/apply/`)
          : undefined;

      if (applied) {
        // Authentik answers at once and a worker task does the apply. `applyAfterReads` delays the result.
        const reads = opts.applyAfterReads ?? 0;

        if (reads > 0) pendingApplies.set(applied, { reads });
        else settleApply(applied);

        return Promise.resolve(out(200, applied));
      }

      // `last_applied` is `auto_now` in authentik: each save of the instance moves it.
      if (found && method === "PATCH" && collection === "/api/v3/managed/blueprints/")
        return Promise.resolve(out(200, Object.assign(found, body, { last_applied: `fake-time-${++id}` })));
      if (found && method === "PATCH") return Promise.resolve(out(200, Object.assign(found, body)));
    }

    if (item === "/api/v3/crypto/certificatekeypairs/generate/" && method === "POST") {
      const pk = uuid();
      const entry: Json = {
        pk,
        name: String(body.common_name),
        private_key_type: body.alg === "ecdsa" ? "ec" : "rsa",
        jwk: fakeJwk(pk),
      };
      keys.push(entry);
      return Promise.resolve(out(200, { pk, name: entry.name }));
    }

    const jwks = /^\/application\/o\/([^/]+)\/jwks\/$/.exec(item);

    if (jwks && method === "GET") {
      const app = apps.find((json) => json.slug === jwks[1]);
      const provider = providers.find((json) => app && json.pk === app.provider);
      const key = keys.find((json) => provider && json.pk === provider.signing_key);
      const jwk = key?.jwk as Json | undefined;
      return Promise.resolve(out(200, { keys: jwk ? [{ ...jwk, alg: "ES256", use: "sig" }] : [] }));
    }

    const mapBase =
      opts.newMappingPath === false ? "/api/v3/propertymappings/scope/" : "/api/v3/propertymappings/provider/scope/";
    if (item.startsWith("/api/v3/propertymappings/") && !item.startsWith(mapBase))
      return Promise.resolve(out(404, { detail: "not found" }));
    if (item === mapBase && method === "GET" && url.searchParams.has("managed"))
      return Promise.resolve(out(200, list(managed, url.searchParams, "managed")));
    if (item === mapBase && method === "GET")
      return Promise.resolve(out(200, list(mappings, url.searchParams, "name")));

    if (item === mapBase && method === "POST") {
      const entry = { pk: uuid(), ...body };
      mappings.push(entry);
      return Promise.resolve(out(201, entry));
    }

    const mm = item.startsWith(mapBase) ? mappings.find((json) => item === `${mapBase}${json.pk}/`) : undefined;
    if (mm && method === "PATCH") return Promise.resolve(out(200, Object.assign(mm, body)));
    if (item === "/api/v3/providers/oauth2/" && method === "GET")
      return Promise.resolve(out(200, list(providers, url.searchParams, "name")));
    const pm = providers.find((json) => item === `/api/v3/providers/oauth2/${json.pk}/`);

    if (item === "/api/v3/providers/oauth2/" && method === "POST") {
      if (opts.rejectProviders) return Promise.resolve(out(400, { name: ["bad name"] }));
      if (opts.redirectAsString && Array.isArray(body.redirect_uris))
        return Promise.resolve(out(400, { redirect_uris: ["Not a valid string."] }));
      const pk = ++providerPk;
      const made = {
        pk,
        client_id: `cid-${pk}`,
        ...(body.client_type === "confidential" ? { client_secret: `fake-secret-${pk}` } : {}),
        ...body,
      };
      providers.push(made);
      return Promise.resolve(out(201, made));
    }

    if (pm && method === "GET") return Promise.resolve(out(200, pm));
    if (item === "/api/v3/flows/instances/" && method === "GET")
      return Promise.resolve(out(200, list(flows, url.searchParams, "slug")));

    if (item === "/api/v3/flows/instances/" && method === "POST") {
      const entry = { pk: uuid(), policybindingmodel_ptr_id: uuid(), ...body };
      flows.push(entry);
      return Promise.resolve(out(201, entry));
    }

    const fm = flows.find((json) => item === `/api/v3/flows/instances/${json.slug}/`);
    if (fm && method === "PATCH") return Promise.resolve(out(200, Object.assign(fm, body)));
    // The fake keeps the order of the list. It ignores `has_key` and `ordering`.
    if (item === "/api/v3/crypto/certificatekeypairs/" && method === "GET")
      return Promise.resolve(out(200, list(keys, url.searchParams, "name")));

    if (item === "/api/v3/core/applications/" && method === "POST") {
      const made = { pk: uuid(), ...body };
      apps.push(made);
      return Promise.resolve(out(201, made));
    }

    if (pm && method === "PATCH") return Promise.resolve(out(200, Object.assign(pm, body)));
    if (pm && method === "DELETE") return Promise.resolve((providers.splice(providers.indexOf(pm), 1), out(204)));
    if (item === "/api/v3/core/groups/" && method === "GET")
      return Promise.resolve(out(200, list(groups, url.searchParams, "name")));

    if (item === "/api/v3/core/groups/" && method === "POST") {
      const entry = { pk: uuid(), users: [], ...body };
      groups.push(entry);
      return Promise.resolve(out(201, entry));
    }

    const gm = groups.find((json) => item.startsWith(`/api/v3/core/groups/${json.pk}/`));
    if (gm && method === "PATCH") return Promise.resolve(out(200, Object.assign(gm, body)));
    if (gm && item.endsWith("/add_user/") && method === "POST")
      return Promise.resolve((gm.users?.push(body.pk), out(204)));
    // Authentik 2026.8.4 refuses a target that is not the id of a policy binding model: an application pk, or the
    // `policybindingmodel_ptr_id` of a flow or a flow stage binding. The pk of a flow or a stage binding gets 400.
    const policyTargets = new Set<unknown>([
      ...apps.map((json) => json.pk),
      ...[...flows, ...collections["/api/v3/flows/bindings/"]].map((json) => json.policybindingmodel_ptr_id),
    ]);
    const target = url.searchParams.get("target");
    if (item === "/api/v3/policies/bindings/" && method === "GET" && target !== null && !policyTargets.has(target))
      return Promise.resolve(
        out(400, { target: ["Select a valid choice. That choice is not one of the available choices."] }),
      );
    if (item === "/api/v3/policies/bindings/" && method === "GET")
      return Promise.resolve(
        out(200, {
          results: bindings.filter(
            (json) => !url.searchParams.has("target") || json.target === url.searchParams.get("target"),
          ),
        }),
      );

    if (item === "/api/v3/policies/bindings/" && method === "POST") {
      const entry = { pk: uuid(), ...body };
      bindings.push(entry);
      return Promise.resolve(out(201, entry));
    }

    const bm = bindings.find((json) => item === `/api/v3/policies/bindings/${String(json.pk)}/`);
    if (bm && method === "PATCH") return Promise.resolve(out(200, Object.assign(bm, body)));

    // The caller as authentik shows it: `{ user: { ..., is_superuser } }`. An unknown token is the admin.
    if (item === "/api/v3/core/users/me/" && method === "GET") {
      const bearer = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
      const owner = users.find((json) => json.pk === tokens.find((entry) => entry.key === bearer)?.user);
      return Promise.resolve(
        out(200, {
          user: owner ? { is_superuser: false, ...owner } : { pk: 1, username: "akadmin", is_superuser: true },
        }),
      );
    }

    // The permissions that a role holds on whole models, as `?role=<pk>` lists them.
    if (item === "/api/v3/rbac/permissions/" && method === "GET") {
      const wanted = url.searchParams.get("role");
      return Promise.resolve(
        out(200, {
          results: grants
            .filter((grant) => grant.global && grant.role === wanted)
            .map((grant) => ({ codename: grant.permission.split(".")[1] })),
        }),
      );
    }

    const userItem = /^\/api\/v3\/core\/users\/(\d+)\/$/.exec(item);
    const account = userItem ? users.find((json) => String(json.pk) === userItem[1]) : undefined;
    if (account && method === "GET") return Promise.resolve(out(200, account));
    if (item === "/api/v3/core/users/" && method === "GET")
      return Promise.resolve(out(200, list(users, url.searchParams, "username")));
    if (item === "/api/v3/core/applications/" && method === "GET")
      return Promise.resolve(out(200, list(apps, url.searchParams, "slug")));
    const am = apps.find((json) => item === `/api/v3/core/applications/${json.slug}/`);
    if (am && method === "GET") return Promise.resolve(out(200, am));
    if (am && method === "PATCH") return Promise.resolve(out(200, Object.assign(am, body)));
    if (am && method === "DELETE") return Promise.resolve((apps.splice(apps.indexOf(am), 1), out(204)));
    return Promise.resolve(out(404, { detail: `no route ${method} ${item}` }));
  }) as unknown as typeof globalThis.fetch;

  // The models of the objects that a view token reads. Authentik shows such a caller only the objects that its roles may view.
  const MODELS: Record<string, string> = {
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
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await handle(input, init);
    const bearer = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
    const token = tokens.find((json) => json.key === bearer);
    if (!token || response.status !== 200 || (init?.method ?? "GET") !== "GET") return response;

    const path = new URL(requestUrl(input)).pathname;
    const prefix = Object.keys(MODELS).find((candidate) => path.startsWith(candidate));
    if (!prefix) return response;

    // The roles of the token's account. The assignment of rights is read from the grants of those roles.
    const roleIds = collections["/api/v3/rbac/roles/"]
      .filter((json) => json.users?.includes(token.user))
      .map((json) => json.pk);
    const model = MODELS[prefix];
    const permission = `view_${model.split(".")[1]}`;
    const visible = (json: Json) =>
      grants.some(
        (grant) =>
          roleIds.includes(grant.role) &&
          grant.model === model &&
          grant.permission.endsWith(`.${permission}`) &&
          (grant.global || grant.object_pk === String(json.pk)),
      );
    const data = (await response.json()) as Json;

    if (Array.isArray(data.results))
      return new Response(JSON.stringify({ ...data, results: data.results.filter(visible) }), { status: 200 });
    return visible(data)
      ? new Response(JSON.stringify(data), { status: 200 })
      : new Response(JSON.stringify({ detail: "Not found." }), { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return {
    fetch,
    mappings,
    providers,
    groups,
    apps,
    bindings,
    keys,
    flows,
    collections,
    users,
    tokens,
    grants,
    calls,
    writes: () => calls.filter((call) => call.method !== "GET"),
  };
}
