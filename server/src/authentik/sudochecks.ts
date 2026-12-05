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

/** A stage that the sudo flow must hold, and the order of its binding. */
interface FlowStage {
  name: string;
  stage: Json | undefined;
  order: number;
}

/** How to check the flow: its name in the messages, and whether the setup only shows a plan. */
interface FlowCheck {
  where: string;
  plan: boolean | undefined;
}

const cachedPolicyProblem = (place: string, json: Json): string =>
  `${place} has a policy binding for ${describeBinding(json, "a known object")}. Authentik caches such results, so the sudo flow must have none. Remove it in authentik`;

/** The policies on an object that has its own policy target. Authentik caches their results, so the sudo flow must have none. */
async function cachedPolicyProblems(ctx: Ctx, place: string, target: Json): Promise<string[]> {
  const policyTargetPk = policyTarget(target);
  if (policyTargetPk === undefined) return [];
  return (await targeting(ctx, POLICY_BINDINGS, policyTargetPk)).map((json) => cachedPolicyProblem(place, json));
}

/** The problems of one stage binding of the flow: a stage that does not belong there, or a policy on the binding. */
async function stageBindingProblems(ctx: Ctx, binding: Json, ours: Set<Pk>, where: string): Promise<string[]> {
  const problems: string[] = [];
  if (!ours.has(binding.stage as Pk))
    problems.push(
      `${where} has another stage. It must hold only the sudo prompt and the passkey, so remove the other stage in authentik`,
    );
  problems.push(...(await cachedPolicyProblems(ctx, `a stage binding of ${where}`, binding)));
  return problems;
}

/** The problem of one stage of the flow: bound more than once, not bound, or at another order. A plan checks only the first. */
function stageOrderProblem(item: FlowStage, bound: Json[], check: FlowCheck): string | undefined {
  const bindings = bound.filter((json) => item.stage?.pk !== undefined && json.stage === item.stage.pk);
  if (bindings.length > 1)
    return `the stage "${item.name}" is bound ${bindings.length} times to ${check.where}. Remove the extra bindings in authentik`;
  if (check.plan) return undefined;
  if (bindings.length === 0) return `the stage "${item.name}" is not bound to ${check.where}`;
  if (bindings[0].order !== item.order)
    return `the stage "${item.name}" is at order ${String(bindings[0].order)} in ${check.where}, not ${item.order}`;
  return undefined;
}

/** The problems of the flow: a policy on it, an other stage, a stage bound twice, a stage not bound, or a wrong order. */
async function flowProblems(
  ctx: Ctx,
  flow: Json & { pk: Pk },
  stages: FlowStage[],
  check: FlowCheck,
): Promise<string[]> {
  const bound = await targeting(ctx, FLOW_BINDINGS, flow.pk);
  const ours = new Set(stages.map((item) => item.stage?.pk).filter(isPk));
  const problems = await cachedPolicyProblems(ctx, check.where, flow);
  for (const binding of bound) problems.push(...(await stageBindingProblems(ctx, binding, ours, check.where)));

  for (const item of stages) {
    const problem = stageOrderProblem(item, bound, check);
    if (problem) problems.push(problem);
  }

  return problems;
}

/** Whether the admin role group, or with no name, any group, may hold the binding of the application. */
function isAllowedBinding(json: Json, adminGroup: string | undefined, group: Json | undefined): boolean {
  if (!adminGroup) return typeof json.group === "string";
  return group?.pk !== undefined && json.group === group.pk;
}

/** The bindings of the application for anything but the admin role group. Only that group may approve sudo. */
async function applicationBindingProblems(
  ctx: Ctx,
  app: Json & { pk: Pk },
  slug: string,
  adminGroup: string | undefined,
): Promise<string[]> {
  const group = adminGroup ? await ctx.find("/api/v3/core/groups/?page_size=200", "name", adminGroup) : undefined;
  const expected = `the group ${adminGroup ?? "of the admins"}`;
  return (await targeting(ctx, POLICY_BINDINGS, app.pk))
    .filter((json) => !isAllowedBinding(json, adminGroup, group))
    .map(
      (json) =>
        `"${slug}" has a binding for ${describeBinding(json, expected)}. Only the admin role group may approve sudo, so remove it in authentik`,
    );
}

/** The flow and the application must exist. A plan does not make them yet, so it does not need them. */
function missingObjectProblems(
  flow: Json | undefined,
  app: Json | undefined,
  names: ReturnType<typeof sudoNames>,
): string[] {
  return [
    ...(flow ? [] : [`flow not found: ${names.flow}`]),
    ...(app ? [] : [`application not found: ${names.application}`]),
  ];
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
  const stages: FlowStage[] = [
    { name: names.prompt, stage: prompt, order: 10 },
    { name: names.passkey, stage: passkey, order: 20 },
  ];
  if (flow?.pk !== undefined)
    problems.push(
      ...(await flowProblems(ctx, { ...flow, pk: flow.pk }, stages, {
        where: `the flow "${names.flow}"`,
        plan: options.plan,
      })),
    );

  // By slug, not from the list: authentik lists an application only for a caller that may open it, and a view token
  // that is not a superuser may not. The object right is enough to read it.
  const app = await readApplication(ctx, names.application);
  if (!options.plan) problems.push(...missingObjectProblems(flow, app, names));
  if (app?.pk !== undefined)
    problems.push(
      ...(await applicationBindingProblems(ctx, { ...app, pk: app.pk }, names.application, options.adminGroup)),
    );
  return problems;
}
