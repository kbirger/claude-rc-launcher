import { ApiError } from "./ctx";
import type { Ctx, Json } from "./ctx";
import { redirectsAsText, sameRedirects } from "./redirects";
import type { Redirect } from "./redirects";

/** The ids that a provider points to. A missing one means that authentik lacks the object, and the setup reports it. */
export interface ProviderRefs {
  authz?: string;
  invalid?: string;
  key?: string;
}

/** What one OAuth2 provider must be: the web client is confidential, the CLI client is public. */
export interface ProviderSpec {
  name: string;
  kind: "web" | "cli";
  redirects: Redirect[];
  mappings: string[];
}

/**
 * The grant types that both clients need: the login, and the refresh token that the CLI and the phone app keep. The
 * setup adds a missing one and never removes one.
 */
export const PROVIDER_GRANTS = ["authorization_code", "refresh_token"];

/**
 * How long before its end authentik replaces a refresh token at a renewal. The phone app renews about every 12 hours at
 * most, so a week lets a login go on for as long as the app or the CLI is in use. `seconds=0` would replace the token at
 * every renewal, and then one lost answer ends the login.
 */
const REFRESH_THRESHOLD = "days=7";

/**
 * What the web form of authentik fills in for a new provider. It is shorter than the time between two renewals, so the
 * login ends with its first token.
 */
const FORM_THRESHOLD = "hours=1";

/** The grant types that [json] lacks. An authentik without the field (before 2026.2) allows every grant. */
const missingGrants = (json: Json): string[] => {
  const have: unknown = json.grant_types;
  return Array.isArray(have) ? PROVIDER_GRANTS.filter((grant) => !have.includes(grant)) : [];
};

const PROVIDERS = "/api/v3/providers/oauth2/";

/** Whether authentik refused the redirects of a new provider because they are a list. */
const refusesRedirectList = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 400 && error.message.includes("redirect_uris");

/** Makes one OAuth2 provider, or brings an existing one in line with its spec. */
export class ProviderSync {
  constructor(
    private readonly ctx: Ctx,
    private readonly spec: ProviderSpec,
    private readonly refs: ProviderRefs,
  ) {}

  private get clientType(): "confidential" | "public" {
    return this.spec.kind === "web" ? "confidential" : "public";
  }

  /** It returns the provider, or `undefined` when the provider does not exist and the objects for it are missing. */
  async ensure(): Promise<Json | undefined> {
    const found = await this.ctx.find(PROVIDERS, "name", this.spec.name);
    return found ? this.ensureExisting(found) : this.create();
  }

  private async ensureExisting(found: Json): Promise<Json> {
    const { name } = this.spec;
    const json: Json = (await this.ctx.call("GET", `${PROVIDERS}${found.pk}/`)) ?? found;

    if (json.client_type && json.client_type !== this.clientType) {
      this.ctx.problems.push(
        `the provider "${name}" has client type ${json.client_type}, but it must be ${this.clientType}. Change it in authentik or delete the provider`,
      );
      return json;
    }

    const have: string[] = json.property_mappings ?? [];
    const missing = this.spec.mappings.filter((mapping) => !have.includes(mapping));
    const drift = { ...this.driftedRefs(json), ...grantDrift(json), ...thresholdDrift(json) };

    if (this.isUpToDate(json, missing, drift)) this.ctx.log(`ok: the provider "${name}" is up to date`);
    else await this.update(json, [...have, ...missing], drift);

    return json;
  }

  private isUpToDate(json: Json, missing: string[], drift: Json): boolean {
    return (
      sameRedirects(json.redirect_uris, this.spec.redirects) && missing.length === 0 && Object.keys(drift).length === 0
    );
  }

  /** The key and the flows that differ from what the setup found. */
  private driftedRefs(json: Json): Json {
    const { authz, invalid, key } = this.refs;
    const drift: Json = {};
    if (key && json.signing_key !== key) drift.signing_key = key;
    if (authz && json.authorization_flow !== authz) drift.authorization_flow = authz;
    if (invalid && json.invalidation_flow !== invalid) drift.invalidation_flow = invalid;
    return drift;
  }

  private async update(json: Json, mappings: string[], drift: Json): Promise<void> {
    const keepsList = Array.isArray(json.redirect_uris) || json.redirect_uris === undefined;
    await this.ctx.write(`update the provider "${this.spec.name}"`, "PATCH", `${PROVIDERS}${json.pk}/`, {
      redirect_uris: keepsList ? this.spec.redirects : redirectsAsText(this.spec.redirects),
      property_mappings: mappings,
      ...drift,
    });
  }

  private async create(): Promise<Json | undefined> {
    const { authz, invalid, key } = this.refs;
    if (!authz || !invalid || !key) return undefined;
    const what = `create the provider "${this.spec.name}" (${this.clientType} client)`;

    try {
      return await this.ctx.write(what, "POST", PROVIDERS, this.newBody(this.spec.redirects));
    } catch (error) {
      if (!refusesRedirectList(error)) throw error;
      // An older authentik takes the redirects as one string.
      return await this.ctx.write(what, "POST", PROVIDERS, this.newBody(redirectsAsText(this.spec.redirects)));
    }
  }

  private newBody(redirectUris: unknown): Json {
    return {
      name: this.spec.name,
      client_type: this.clientType,
      authorization_flow: this.refs.authz,
      invalidation_flow: this.refs.invalid,
      signing_key: this.refs.key,
      property_mappings: this.spec.mappings,
      redirect_uris: redirectUris,
      grant_types: PROVIDER_GRANTS,
      refresh_token_threshold: REFRESH_THRESHOLD,
    };
  }
}

/** The grant types to write, when [json] lacks one of {@link PROVIDER_GRANTS}. */
function grantDrift(json: Json): Json {
  const missing = missingGrants(json);
  return missing.length === 0 ? {} : { grant_types: [...(json.grant_types as string[]), ...missing] };
}

/** The refresh token threshold to write, when [json] still has the value of the web form. Any other value stays. */
function thresholdDrift(json: Json): Json {
  return json.refresh_token_threshold === FORM_THRESHOLD ? { refresh_token_threshold: REFRESH_THRESHOLD } : {};
}
