import { ApiError, textOf } from "./ctx";
import type { Ctx, Json } from "./ctx";
import { ProviderSync } from "./ProviderSync";
import type { ProviderRefs } from "./ProviderSync";
import { sudoNames } from "./settings";
import type { Settings } from "./settings";

export interface AppsResult {
  issuer: string;
  webClientId?: string;
  webClientSecret?: string;
  cliClientId?: string;
  cliIssuer: string;
  cliJwksUrl: string;
}

/** The CLI listens on the loopback address with a port that changes at every login. */
export const CLI_REDIRECT = String.raw`^http://127\.0\.0\.1:\d+/callback$`;

/** The phone app logs in through the CLI provider, with a private-use redirect of its application id (RFC 8252). */
export const APP_REDIRECT = "io.github.kbirger.clauderc:/oauth";

export async function scopeMappingPk(ctx: Ctx, name: string): Promise<string | undefined> {
  const managed = `goauthentik.io/providers/oauth2/scope-${name}`;

  for (const path of ["/api/v3/propertymappings/provider/scope/", "/api/v3/propertymappings/scope/"]) {
    try {
      return textOf((await ctx.find(path, "managed", managed))?.pk);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
  }

  return undefined;
}

/** Makes the application or links it to its provider. It returns the application, or `undefined` in a plan that would make it. */
export async function ensureApplication(
  ctx: Ctx,
  slug: string,
  name: string,
  provider: Json | undefined,
): Promise<Json | undefined> {
  const app = await ctx.find("/api/v3/core/applications/?superuser_full_list=true", "slug", slug);
  const providerPk = provider?.pk;
  if (app && (!providerPk || app.provider === providerPk)) ctx.log(`ok: the application "${slug}" exists`);
  else if (app)
    await ctx.write(`link the application "${slug}" to its provider`, "PATCH", `/api/v3/core/applications/${slug}/`, {
      provider: providerPk,
    });
  else
    return await ctx.write(`create the application "${slug}"`, "POST", "/api/v3/core/applications/", {
      name,
      slug,
      ...(providerPk ? { provider: providerPk } : {}),
    });
  return app;
}

/** The pk of an authentik flow by its slug. */
const flowPk = async (ctx: Ctx, slug: string): Promise<string | undefined> =>
  textOf((await ctx.find("/api/v3/flows/instances/", "slug", slug))?.pk);

/** The first key pair by name, but never the dedicated key of the sudo application, which the nodes pin. */
async function signingKeyPk(ctx: Ctx, settings: Settings): Promise<string | undefined> {
  const pairs = await ctx.call("GET", "/api/v3/crypto/certificatekeypairs/?has_key=true&ordering=name");
  return textOf(pairs?.results?.find((json) => json.name !== sudoNames(settings.sudoSlug).key)?.pk);
}

/** The flows and the key that every provider needs. */
async function findProviderRefs(ctx: Ctx, settings: Settings): Promise<ProviderRefs> {
  return {
    authz: await flowPk(ctx, "default-provider-authorization-implicit-consent"),
    invalid: await flowPk(ctx, "default-provider-invalidation-flow"),
    key: await signingKeyPk(ctx, settings),
  };
}

/** Reports each missing object as a problem. It returns whether the providers can be made. */
function reportMissingRefs(ctx: Ctx, refs: ProviderRefs): boolean {
  if (!refs.authz) ctx.problems.push("flow not found: default-provider-authorization-implicit-consent");
  if (!refs.invalid) ctx.problems.push("flow not found: default-provider-invalidation-flow");
  if (!refs.key) ctx.problems.push("no signing key found: make or import a certificate key pair in authentik");
  return Boolean(refs.authz && refs.invalid && refs.key);
}

/** The default scope mappings, the extra scopes, and the role mapping, as the ids that a provider takes. */
async function providerMappings(ctx: Ctx, extraScopes: string[], roleMappingPk?: string): Promise<string[]> {
  const pks = await Promise.all(
    ["openid", "email", "profile", ...extraScopes].map((scope) => scopeMappingPk(ctx, scope)),
  );
  return [...pks.filter((pk): pk is string => !!pk), ...(roleMappingPk ? [roleMappingPk] : [])];
}

/** The client of the web provider. The client secret is returned in an apply run only, and never logged. */
function webValues(ctx: Ctx, web: Json | undefined): Pick<AppsResult, "webClientId" | "webClientSecret"> {
  return {
    ...(web?.client_id ? { webClientId: web.client_id } : {}),
    ...(ctx.apply && web?.client_secret ? { webClientSecret: web.client_secret } : {}),
  };
}

/** What the hub needs of the two applications. */
function hubValues(
  ctx: Ctx,
  web: Json | undefined,
  cli: Json | undefined,
): Omit<AppsResult, "issuer" | "cliIssuer" | "cliJwksUrl"> {
  return {
    ...webValues(ctx, web),
    ...(cli?.client_id ? { cliClientId: cli.client_id } : {}),
  };
}

/** The two providers and the two applications. It returns the values that the hub needs. The client secret is returned, never logged. */
export async function ensureApplications(
  ctx: Ctx,
  settings: Settings,
  publicUrl: string,
  roleMappingPk?: string,
): Promise<AppsResult> {
  const refs = await findProviderRefs(ctx, settings);
  const complete = reportMissingRefs(ctx, refs);
  const urls = {
    issuer: `${ctx.url}/application/o/${settings.webApp.slug}/`,
    cliIssuer: `${ctx.url}/application/o/${settings.cliApp.slug}/`,
    cliJwksUrl: `${ctx.url}/application/o/${settings.cliApp.slug}/jwks/`,
  };
  if (!complete) return urls;

  const web = await new ProviderSync(
    ctx,
    {
      name: settings.webApp.provider,
      kind: "web",
      redirects: [{ matching_mode: "strict", url: `${publicUrl}/auth/callback` }],
      mappings: await providerMappings(ctx, [], roleMappingPk),
    },
    refs,
  ).ensure();
  const cli = await new ProviderSync(
    ctx,
    {
      name: settings.cliApp.provider,
      kind: "cli",
      redirects: [
        { matching_mode: "regex", url: CLI_REDIRECT },
        { matching_mode: "strict", url: APP_REDIRECT },
      ],
      mappings: await providerMappings(ctx, ["offline_access"], roleMappingPk),
    },
    refs,
  ).ensure();
  await ensureApplication(ctx, settings.webApp.slug, settings.webApp.name, web);
  await ensureApplication(ctx, settings.cliApp.slug, settings.cliApp.name, cli);
  return { ...urls, ...hubValues(ctx, web, cli) };
}
