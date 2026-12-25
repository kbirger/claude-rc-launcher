import { BLUEPRINT_INSTANCE_NAME, BLUEPRINT_PATH, sudoNames, sudoStructureProblems } from "../../authentik";
import type { Ctx, Json } from "../../authentik";
import type { ExpectFile, ExpectObject, ExpectRef } from "./authentikupdate";

const INSTANCES = "/api/v3/managed/blueprints/";
const APPLICATIONS = "/api/v3/core/applications/";
const DEFAULT_SLUG = "claude-rc-sudo";
const DEFAULT_ADMIN_GROUP = "ak-clauderc-admins";

type Scalar = string | number | boolean;

const show = (value: unknown) => {
  const text = value === undefined ? "nothing" : JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
};

/** Plain values are equal as written. A list of plain values is a set: authentik does not promise its order. */
function sameValue(have: unknown, want: Scalar | Scalar[]): boolean {
  if (Array.isArray(want)) {
    const items = Array.isArray(have) ? (have as unknown[]) : undefined;
    return items !== undefined && JSON.stringify(items.map(String).sort()) === JSON.stringify(want.map(String).sort());
  }

  return have === want;
}

/** A reason when a field of the object in authentik differs from the release. */
function fieldsProblem(
  found: Json,
  object: ExpectObject,
  what: string,
  values: Record<string, string>,
): string | undefined {
  for (const [field, want] of Object.entries(object.fields)) {
    // A multi-line value is an expression. The blueprint keeps it as it is, without placeholders.
    const expected = typeof want === "string" && !want.includes("\n") ? fill(want, values) : want;
    if (!sameValue(found[field], expected))
      return `${what} has ${field} ${show(found[field])}, the release has ${show(expected)}`;
  }

  return undefined;
}

/** Whether the references of a field, by pk, are the pks that the release names. Both are sets. */
function samePks(field: unknown, wanted: string[]): boolean {
  const have = Array.isArray(field) ? (field as unknown[]).map(String) : [String(field)];
  return JSON.stringify([...have].sort()) === JSON.stringify([...wanted].sort());
}

/** `{slug}` and `{admin_group}` of a one-line string, from the context of the blueprint instance. */
const fill = (text: string, values: Record<string, string>) =>
  text.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);

/** A setting of the instance context that is a text and not empty, or its default. */
const textOrDefault = (value: unknown, fallback: string): string =>
  typeof value === "string" && value !== "" ? value : fallback;

/** The slug and the admin group of the blueprint instance, and the values for the placeholders of the release. */
function contextValues(raw: unknown): { slug: string; adminGroup: string; values: Record<string, string> } {
  const context = (raw ?? {}) as Record<string, unknown>;
  const slug = textOrDefault(context.slug, DEFAULT_SLUG);
  const adminGroup = textOrDefault(context.admin_group, DEFAULT_ADMIN_GROUP);
  const values: Record<string, string> = { slug, admin_group: adminGroup };
  if (typeof context.public_url === "string") values.public_url = context.public_url;
  return { slug, adminGroup, values };
}

/**
 * Why authentik does not match the release. `not-applied`: the last apply was good, but of an older file, so authentik
 * can still catch up by itself. `differs`: somebody must look at it.
 */
export interface ReadBackProblem {
  cause: "not-applied" | "differs";
  reason: string;
}

/** A reason when the blueprint instance is missing or did not succeed. */
function instanceProblem(instance: Json | undefined): string | undefined {
  if (!instance) return `the blueprint instance "${BLUEPRINT_INSTANCE_NAME}" does not exist in authentik yet`;

  if (instance.status !== "successful") {
    return `the blueprint instance "${BLUEPRINT_INSTANCE_NAME}" has the status ${show(instance.status)}, not "successful"`;
  }

  return undefined;
}

/**
 * One poll of authentik, with GET calls only. Every field of `expect.json` is compared with the value of the release,
 * with `{slug}` and `{admin_group}` taken from the context of the blueprint instance. A named object is found by
 * `?key=value` on its list path. An object with a `match` (the stage bindings of the flow and the policy binding of the
 * application) is the item of the list whose fields equal the match, each reference resolved to its pk. `refs` compare
 * by pk, and a list of them as a set.
 */
export class ReadBack {
  /** `yamlHash` is the `last_applied_hash` that authentik must hold for the release file. */
  constructor(
    private ctx: Ctx,
    private yamlHash: string,
    private expectFile: ExpectFile,
  ) {}

  /**
   * A reason when the token belongs to a superuser, else `undefined`. The token must only view. A superuser token can do
   * more, so the update does not trust the read of it. This is one GET, and the caller makes it once per update.
   */
  static async viewerProblem(ctx: Ctx): Promise<string | undefined> {
    const me = await ctx.call("GET", "/api/v3/core/users/me/");
    const user = me?.user as { is_superuser?: unknown; username?: unknown } | undefined;
    if (user?.is_superuser === true)
      return `the user of the view token (${typeof user.username === "string" ? user.username : "unknown"}) is a superuser. The token must belong to the view-only service account`;
    return undefined;
  }

  /** `undefined` when authentik holds what the release says. Else the reason. */
  async problem(): Promise<ReadBackProblem | undefined> {
    const instance = await this.instance();
    const unusable = instanceProblem(instance);
    if (unusable !== undefined) return { cause: "differs", reason: unusable };
    const otherFile = this.hashProblem(instance);
    if (otherFile !== undefined) return { cause: "not-applied", reason: otherFile };
    const reason = await this.objectsProblem(instance);
    return reason === undefined ? undefined : { cause: "differs", reason };
  }

  private async objectsProblem(instance: Json | undefined): Promise<string | undefined> {
    const { slug, adminGroup, values } = contextValues(instance?.context);

    for (const object of this.expectFile.objects) {
      const reason = await this.compare(object, values);
      if (reason) return reason;
    }

    const problems = await sudoStructureProblems(this.ctx, sudoNames(slug), { adminGroup });

    if (problems.length > 0)
      return `somebody changed the flow, or an object of it, in authentik: ${problems.join("; ")}`;
    return undefined;
  }

  /** A reason when the last file that the blueprint instance applied is not the release file. */
  private hashProblem(instance: Json | undefined): string | undefined {
    if (instance?.last_applied_hash !== this.yamlHash) {
      return `the blueprint instance has applied another file: its last applied hash is ${String(instance?.last_applied_hash).slice(0, 16)}..., the release file has ${this.yamlHash.slice(0, 16)}...`;
    }

    return undefined;
  }

  private async instance(): Promise<Json | undefined> {
    const list = `${INSTANCES}?page_size=200`;
    return (
      (await this.ctx.find(list, "path", BLUEPRINT_PATH)) ??
      (await this.ctx.find(list, "name", BLUEPRINT_INSTANCE_NAME))
    );
  }

  /** The object that `reference` names, by its one name or slug. */
  private async lookup(reference: ExpectRef, values: Record<string, string>): Promise<Json | undefined> {
    const value = fill(reference.value, values);

    // The list of applications hides the ones that the caller may not open, so the view token reads it by its slug.
    if (reference.path === APPLICATIONS && reference.key === "slug") {
      try {
        return await this.ctx.call("GET", `${APPLICATIONS}${encodeURIComponent(value)}/`);
      } catch (error) {
        if ((error as { status?: number }).status === 404) return undefined;
        throw error;
      }
    }

    return this.ctx.find(`${reference.path}?page_size=200`, reference.key, value);
  }

  /** A reason when the object of the release is missing in authentik or differs from it. */
  private async compare(object: ExpectObject, values: Record<string, string>): Promise<string | undefined> {
    const { what, found } = await this.locate(object, values);
    if (!found) return `${what} is missing in authentik`;
    return fieldsProblem(found, object, what, values) ?? (await this.refsProblem(found, object, what, values));
  }

  /** The object in authentik that the release object names or matches, and a text that says which one it is. */
  private async locate(
    object: ExpectObject,
    values: Record<string, string>,
  ): Promise<{ what: string; found: Json | undefined }> {
    if (object.key !== undefined && object.value !== undefined) {
      const reference = { path: object.path, key: object.key, value: object.value };
      return {
        what: `the object ${show(fill(object.value, values))} (${object.path})`,
        found: await this.lookup(reference, values),
      };
    }

    return {
      what: `the object of ${object.path} that matches ${show(object.match)}`,
      found: await this.byMatch(object, values),
    };
  }

  /** A reason when a reference of the object names a missing object, or the object holds other objects than named. */
  private async refsProblem(
    found: Json,
    object: ExpectObject,
    what: string,
    values: Record<string, string>,
  ): Promise<string | undefined> {
    for (const [field, reference] of Object.entries(object.refs ?? {})) {
      const wanted = Array.isArray(reference) ? reference : [reference];
      const { pks, missing } = await this.pksOf(wanted, values);
      if (missing) return `${what} needs ${show(fill(missing.value, values))}, which is missing in authentik`;

      if (!samePks(found[field], pks))
        return `${what} has other objects in ${field} than the release names (${wanted.map((item) => show(fill(item.value, values))).join(", ")})`;
    }

    return undefined;
  }

  /** The pks of the objects that `wanted` names, in order. `missing` is the first one that authentik does not hold. */
  private async pksOf(
    wanted: ExpectRef[],
    values: Record<string, string>,
  ): Promise<{ pks: string[]; missing?: ExpectRef }> {
    const pks: string[] = [];

    for (const item of wanted) {
      const target = await this.lookup(item, values);
      if (target?.pk === undefined) return { pks, missing: item };
      pks.push(String(target.pk));
    }

    return { pks };
  }

  /**
   * The fields of `match` with each reference resolved to its pk, and the first reference field as the list filter.
   * Undefined when a reference names a missing object.
   */
  private async resolveMatch(
    object: ExpectObject,
    values: Record<string, string>,
  ): Promise<{ wanted: Record<string, unknown>; filter: [string, unknown] | undefined } | undefined> {
    const wanted: Record<string, unknown> = {};
    let filter: [string, unknown] | undefined;

    for (const [field, value] of Object.entries(object.match ?? {})) {
      if (typeof value !== "object") {
        wanted[field] = value;
        continue;
      }

      const target = await this.lookup(value, values);
      if (target?.pk === undefined) return undefined;
      wanted[field] = target.pk;
      filter ??= [field, target.pk];
    }

    return { wanted, filter };
  }

  /** An object with no name of its own: the item of the list whose fields equal `match`, each reference resolved to its pk. */
  private async byMatch(object: ExpectObject, values: Record<string, string>): Promise<Json | undefined> {
    const match = await this.resolveMatch(object, values);
    if (!match?.filter) return undefined;
    const { wanted, filter } = match;
    const listed = await this.ctx.call("GET", `${object.path}?${filter[0]}=${String(filter[1])}&page_size=200`);
    return listed?.results?.find((json) =>
      Object.entries(wanted).every(([field, value]) => String(json[field]) === String(value)),
    );
  }
}
