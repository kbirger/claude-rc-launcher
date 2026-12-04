import type { Ctx, Json, Pk } from "./ctx";
import { describeBinding } from "./roles";
import type { Settings } from "./settings";

/**
 * Access: a member of a role group may sign in to both applications. Without a binding, authentik answers "Permission denied".
 * Access comes from the role groups only. Any other binding, such as one for a single user, is reported and left in place.
 */
export class AppAccess {
  constructor(
    private readonly ctx: Ctx,
    private readonly settings: Settings,
    private readonly groups: Map<string, Json | undefined>,
    /** True when the setup makes the applications itself, so that a plan may find them missing. */
    private readonly appsMadeBySetup: boolean,
  ) {}

  async ensure(): Promise<void> {
    for (const slug of [this.settings.webApp.slug, this.settings.cliApp.slug]) await this.ensureApp(slug);
  }

  private async ensureApp(slug: string): Promise<void> {
    const app = await this.ctx.find("/api/v3/core/applications/?superuser_full_list=true", "slug", slug);

    if (!app && !this.ctx.apply && this.appsMadeBySetup) {
      this.ctx.log(`would let the role groups sign in to "${slug}", after the application exists`);
      return;
    }

    if (!app) {
      this.ctx.problems.push(`application not found: ${slug}`);
      return;
    }

    await this.ensureAnyMode(slug, app);
    const bound = await this.bindingsOf(app);
    this.reportForeignBindings(slug, bound);
    await this.bindRoleGroups(slug, app, bound);
  }

  /** "any": one role group is enough. In "all" mode a user would need every binding, so nobody could sign in. */
  private async ensureAnyMode(slug: string, app: Json): Promise<void> {
    if (app.policy_engine_mode === "any") {
      this.ctx.log(`ok: "${slug}" lets in a member of any role group`);
      return;
    }

    await this.ctx.write(
      `set the policy engine mode of "${slug}" to "any"`,
      "PATCH",
      `/api/v3/core/applications/${slug}/`,
      { policy_engine_mode: "any" },
    );
  }

  private async bindingsOf(app: Json): Promise<Json[]> {
    return (await this.ctx.call("GET", `/api/v3/policies/bindings/?target=${app.pk}&page_size=200`))?.results ?? [];
  }

  private reportForeignBindings(slug: string, bound: Json[]): void {
    const roleGroupPks = new Set<Pk>();
    for (const json of this.groups.values()) if (json?.pk !== undefined) roleGroupPks.add(json.pk);

    for (const json of bound) {
      if (json.group !== undefined && roleGroupPks.has(json.group)) continue;
      this.ctx.problems.push(
        `"${slug}" has a binding for ${describeBinding(json, "a role group")}. Access must come from the role groups only, so remove it in authentik`,
      );
    }
  }

  private async bindRoleGroups(slug: string, app: Json, bound: Json[]): Promise<void> {
    for (const [groupIndex, entry] of this.settings.groups.entries()) {
      const group = this.groups.get(entry.name);

      if (group?.pk && bound.some((json) => json.group === group.pk)) {
        this.ctx.log(`ok: "${entry.name}" can sign in to "${slug}"`);
        continue;
      }

      await this.ctx.write(`let the group "${entry.name}" sign in to "${slug}"`, "POST", "/api/v3/policies/bindings/", {
        target: app.pk,
        ...(group?.pk ? { group: group.pk } : {}),
        order: 10 + groupIndex,
        enabled: true,
        negate: false,
        timeout: 30,
      });
    }
  }
}
