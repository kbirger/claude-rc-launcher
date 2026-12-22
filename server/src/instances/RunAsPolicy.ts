import { HttpError } from "../shared/HttpError";

/** The person that a request acts for, as far as the run-as policy needs it. `runAs` is missing when the hub sent no list. */
export interface RunAsActor {
  runAs?: readonly string[];
}

/** The accounts that a node runs sessions as: every account it can switch to (`any`), or a list. */
export type RunAsCeiling = "any" | readonly string[];

/** What the instance backends and the instance routes ask of the run-as policy. */
export interface RunAsCheck {
  /** True when the request in progress may run as `account`. */
  allows(account: string): boolean;
  /** Throws a 403 when the request in progress may not run as `account`. */
  check(account: string): void;
}

/**
 * Which accounts a request may run sessions as. Two limits apply. The ceiling of the node (`instance.allowed_run_as`)
 * holds for every caller, also one that holds a stolen hub key. The list of the person comes from the identity provider
 * through the signed proof of the hub. The service user is on every person's list, so a person without a list entry can
 * still start a default session, when the ceiling has the service user.
 */
export class RunAsPolicy implements RunAsCheck {
  constructor(
    private readonly settings: { ceiling: RunAsCeiling; serviceUser: string },
    private readonly actor: () => RunAsActor | undefined,
  ) {}

  allows(account: string): boolean {
    return this.inCeiling(account) && this.forPerson(account);
  }

  check(account: string): void {
    if (!this.inCeiling(account)) throw new HttpError(403, "run-as not allowed on this node");
    if (!this.forPerson(account)) throw new HttpError(403, "run-as not allowed for this person");
  }

  private inCeiling(account: string): boolean {
    const { ceiling } = this.settings;
    return ceiling === "any" || ceiling.includes(account);
  }

  private forPerson(account: string): boolean {
    const list = this.actor()?.runAs;
    return list === undefined || account === this.settings.serviceUser || list.includes(account);
  }
}

/**
 * The configuration with the ceiling that a node without `allowed_run_as` gets. The entry point decides it: a Linux node
 * that runs as root keeps every account (`any`), as before the key existed, and one that does not runs sessions only as
 * its service user. A Windows node keeps both of its entries.
 */
export function withDefaultCeiling<Settings extends { allowedRunAs?: RunAsCeiling }>(
  cfg: Settings,
  fallback: RunAsCeiling,
): Settings {
  return cfg.allowedRunAs === undefined ? { ...cfg, allowedRunAs: fallback } : cfg;
}

/** The policy of a node from its configuration. With no ceiling at all, the node runs sessions only as its service user. */
export function runAsPolicyFor(
  cfg: { allowedRunAs?: RunAsCeiling; serviceUser: string },
  actor: () => RunAsActor | undefined,
): RunAsPolicy {
  return new RunAsPolicy({ ceiling: cfg.allowedRunAs ?? [cfg.serviceUser], serviceUser: cfg.serviceUser }, actor);
}
