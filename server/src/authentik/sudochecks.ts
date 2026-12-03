/**
 * The read-only safety checks of the sudo objects in authentik. They do GET calls only, so a token with view rights can
 * run them. The setup runs them after it has made the objects, and the update of a node runs them with its view token.
 * A blueprint states what must exist. These checks state what must not exist.
 */
import { ApiError } from "./ctx";
import type { Ctx, Json, Pk } from "./ctx";
import { describeBinding } from "./roles";
import type { sudoNames } from "./settings";

export const POLICY_BINDINGS = "/api/v3/policies/bindings/";
const FLOW_BINDINGS = "/api/v3/flows/bindings/";

const isPk = (pk: Pk | undefined): pk is Pk => pk !== undefined;

/** The objects whose target is `pk`, read from `path`. The list is filtered again here, in case authentik ignores the filter. */
export async function targeting(ctx: Ctx, path: string, pk: Pk): Promise<Json[]> {
  const reply = await ctx.call("GET", `${path}?target=${String(pk)}&page_size=200`);
  return reply?.results?.filter((json) => json.target === pk) ?? [];
}

/**
 * The target id of the policies of an object. A flow and a flow stage binding have their own pk, and their policies bind
 * to `policybindingmodel_ptr_id`. Authentik answers 400 to a policy binding filter on their pk. An application has no
 * such field, because its pk is that id.
 */
export const policyTarget = (json: Json): Pk | undefined => {
  const pointer = json.policybindingmodel_ptr_id;
  return typeof pointer === "string" ? pointer : json.pk;
};

/** The application by its slug. `undefined` when authentik answers 404, which it also does for an object the caller may not view. */
async function readApplication(ctx: Ctx, slug: string): Promise<Json | undefined> {
  try {
    return await ctx.call("GET", `/api/v3/core/applications/${slug}/`);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  }
}

export interface StructureOptions {
  /**
   * The name of the admin role group. With it, a binding of the application for another group is reported. Without it,
   * only a binding that is not for a group is reported, because the names do not hold the group.
   */
  adminGroup?: string;
  /** The setup shows a plan: the bindings and their order are not made yet, so they are not checked. */
  plan?: boolean;
}

/**
 * Problems of the sudo objects that no blueprint can state. It returns an empty list when the flow holds exactly the
 * prompt stage at order 10 and the passkey stage at order 20, and the flow, its stage bindings and the application have
 * no other binding and no policy than the setup makes. It only reads.
 */
export async function sudoStructureProblems(
  ctx: Ctx,
  names: ReturnType<typeof sudoNames>,
  options: StructureOptions = {},
): Promise<string[]> {
  const problems: string[] = [];
  const flow = await ctx.find("/api/v3/flows/instances/", "slug", names.flow);
  const passkey = await ctx.find("/api/v3/stages/authenticator/validate/", "name", names.passkey);
  const prompt = await ctx.find("/api/v3/stages/prompt/stages/", "name", names.prompt);
  const stages = [
    { name: names.prompt, stage: prompt, order: 10 },
    { name: names.passkey, stage: passkey, order: 20 },
  ];
  const where = `the flow "${names.flow}"`;
  const cached = (place: string, json: Json) =>
    problems.push(
      `${place} has a policy binding for ${describeBinding(json, "a known object")}. Authentik caches such results, so the sudo flow must have none. Remove it in authentik`,
    );

  if (flow?.pk !== undefined) {
    const bound = await targeting(ctx, FLOW_BINDINGS, flow.pk);
    const ours = new Set(stages.map((item) => item.stage?.pk).filter(isPk));
    const flowTarget = policyTarget(flow);
    if (flowTarget !== undefined)
      for (const json of await targeting(ctx, POLICY_BINDINGS, flowTarget)) cached(where, json);

    for (const json of bound) {
      if (!ours.has(json.stage as Pk))
        problems.push(
          `${where} has another stage. It must hold only the sudo prompt and the passkey, so remove the other stage in authentik`,
        );
      const bindingTarget = policyTarget(json);
      if (bindingTarget !== undefined)
        for (const policy of await targeting(ctx, POLICY_BINDINGS, bindingTarget))
          cached(`a stage binding of ${where}`, policy);
    }

    for (const { name, stage, order } of stages) {
      const bindings = bound.filter((json) => stage?.pk !== undefined && json.stage === stage.pk);
      if (bindings.length > 1)
        problems.push(
          `the stage "${name}" is bound ${bindings.length} times to ${where}. Remove the extra bindings in authentik`,
        );
      else if (!options.plan && bindings.length === 0) problems.push(`the stage "${name}" is not bound to ${where}`);
      else if (!options.plan && bindings.length === 1 && bindings[0].order !== order)
        problems.push(`the stage "${name}" is at order ${String(bindings[0].order)} in ${where}, not ${order}`);
    }
  }

  // By slug, not from the list: authentik lists an application only for a caller that may open it, and a view token
  // that is not a superuser may not. The object right is enough to read it.
  const app = await readApplication(ctx, names.application);
  if (!options.plan && !flow) problems.push(`flow not found: ${names.flow}`);
  if (!options.plan && !app) problems.push(`application not found: ${names.application}`);

  if (app?.pk !== undefined) {
    const group = options.adminGroup
      ? await ctx.find("/api/v3/core/groups/?page_size=200", "name", options.adminGroup)
      : undefined;

    for (const json of await targeting(ctx, POLICY_BINDINGS, app.pk)) {
      const allowed = options.adminGroup
        ? group?.pk !== undefined && json.group === group.pk
        : typeof json.group === "string";
      if (!allowed)
        problems.push(
          `"${names.application}" has a binding for ${describeBinding(json, `the group ${options.adminGroup ?? "of the admins"}`)}. Only the admin role group may approve sudo, so remove it in authentik`,
        );
    }
  }

  return problems;
}
