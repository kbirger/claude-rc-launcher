import { randomUUID } from "node:crypto";
import type { Config } from "../config";
import { isObject } from "../shared/requests";
import { oidcOf } from "./oidc";
import type { User } from "./oidc";
import type { OidcLoginFlow } from "./OidcLoginFlow";
import { seal, unseal } from "./sealing";

/** The cookie that marks a browser tab as a step of the app, so that the step's end goes back to the app. */
export const APP_STEP_COOKIE = "app_step";

/** Where the browser tab of an app step ends: the app's own link, with the step id and a result code only. */
export const APP_STEP_LINK = "io.github.kbirger.clauderc:/step";

/** The lifetime of the browser session of one step: long enough for a passkey prompt, short enough to forget. */
export const STEP_SESSION_TTL_S = 15 * 60;

const LINK_PURPOSE = "app step";
const LINK_TTL_MS = 60_000;

/** The app link that ends a step with `result`. */
export const appStepLink = (id: string, result: string): string =>
  `${APP_STEP_LINK}?id=${encodeURIComponent(id)}&result=${encodeURIComponent(result)}`;

interface StepLink {
  user: User;
  path: string;
  id: string;
  exp: number;
}

function isStepLink(value: unknown): value is StepLink {
  return (
    isObject(value) &&
    isObject(value.user) &&
    typeof value.path === "string" &&
    typeof value.id === "string" &&
    typeof value.exp === "number"
  );
}

/** A page of the hub itself: a path, not an address of another site, and nothing that leaves the hub. */
const isHubPage = (path: string): boolean => /^\/(?![/\\])[^\s]*$/.test(path);

/** What opening a link gives: the browser session of the step, the step's id and the page to go to. */
export interface OpenedStep {
  session: string;
  id: string;
  path: string;
}

/**
 * The passkey steps of the app in a browser tab (spec 2026-12-16, decision 6). The app asks for a link to one hub page;
 * the link, sealed and good for 60 seconds, gives the tab a short browser session for the same user. The hub keeps
 * nothing.
 */
export class BrowserStep {
  constructor(
    private readonly cfg: Config,
    private readonly flow: Pick<OidcLoginFlow, "sessionFor">,
    private readonly now: () => number,
  ) {}

  /** A link that logs a browser tab in as `user` and opens `path`. Undefined for a path that is not a hub page. */
  issue(user: User, path: string): { url: string; id: string } | undefined {
    if (!isHubPage(path)) return undefined;
    const link: StepLink = { user, path, id: randomUUID(), exp: this.now() + LINK_TTL_MS };
    const sealed = seal(this.secret(), LINK_PURPOSE, link);
    return { url: `${this.publicUrl()}/auth/step?t=${sealed}`, id: link.id };
  }

  /** Opens a link. Undefined when it is not one of the hub's, or when its minute has passed. */
  open(sealed: string): OpenedStep | undefined {
    const link = unseal(this.secret(), LINK_PURPOSE, sealed);
    if (!isStepLink(link) || link.exp <= this.now()) return undefined;
    return { session: this.flow.sessionFor(link.user, { ttlS: STEP_SESSION_TTL_S }), id: link.id, path: link.path };
  }

  private secret(): string {
    return oidcOf(this.cfg).sessionSecret;
  }

  private publicUrl(): string {
    return this.cfg.publicUrl.replace(/\/+$/, "");
  }
}
