import type { Config, ConfigDefaults } from "./parse";
import type { Tbl } from "./Tbl";

/** An account name: a Linux login name, or a Windows account (which can hold capitals, spaces and the `(admin)` entry). */
const ACCOUNT_NAME = /^[\w.$@-][\w.$@ ()-]{0,63}$/u;

/** The fields of `Config` that come from the `[instance]` table. */
export type InstanceSettings = Pick<
  Config,
  | "roots"
  | "scope"
  | "unitDir"
  | "serviceUser"
  | "allowedRunAs"
  | "serviceHome"
  | "servicePath"
  | "sshAuthSock"
  | "claudeBin"
  | "claudeRcArgs"
  | "namePrefix"
  | "installSkill"
  | "installSshConfig"
>;

/**
 * Reads the `[instance]` table. The platform defaults say which keys exist (the systemd keys exist on Linux only) and
 * what each key is when the file leaves it out. The keys are read in a fixed order, so the problems come in that order.
 */
export class InstanceParser {
  constructor(
    private readonly table: Tbl,
    private readonly defaults: ConfigDefaults,
  ) {}

  parse(): InstanceSettings {
    this.refuseUnsupportedKeys();
    const scope = this.scope();
    const serviceUser = this.table.str("service_user") ?? this.defaults.serviceUser();
    const allowedRunAs = this.allowedRunAs();
    const serviceHome = this.serviceHome(serviceUser);
    const unitDir = this.unitDir(scope, serviceHome);
    const roots = this.table.strs("roots", { abs: true, nonEmpty: true }) ?? [serviceHome];
    const claudeBin = this.claudeBin(serviceHome);
    const claudeRcArgs = this.table.strs("claude_rc_args") ?? ["--spawn", "same-dir"];
    const servicePath = this.servicePath(serviceHome);
    const sshAuthSock = this.sshAuthSock();
    const namePrefix = this.table.str("name_prefix") ?? "";
    const installSkill = this.onByDefault("install_skill");
    const installSshConfig = this.onByDefault("install_ssh_config");
    this.table.finish();

    return {
      roots,
      scope,
      unitDir,
      serviceUser,
      ...(allowedRunAs ? { allowedRunAs } : {}),
      serviceHome,
      servicePath,
      sshAuthSock,
      claudeBin,
      claudeRcArgs,
      namePrefix,
      installSkill,
      installSshConfig,
    };
  }

  private onByDefault(key: string): boolean {
    return this.table.bool(key) ?? true;
  }

  /** These keys describe a systemd unit. A node on another platform has none: an error stops a copied Linux config. */
  private refuseUnsupportedKeys(): void {
    for (const key of this.defaults.refusedInstanceKeys) {
      if (this.table.has(key)) this.table.problems.push(`instance.${key} is not supported on ${this.defaults.name}`);
      this.table.skip(key);
    }
  }

  private scope(): "system" | "user" {
    const raw = (this.defaults.systemd ? this.table.str("scope") : undefined) ?? "system";
    if (raw !== "system" && raw !== "user") this.table.problems.push(`instance.scope must be "system" or "user"`);
    return raw === "user" ? "user" : "system";
  }

  /**
   * `allowed_run_as`: a list of account names, or `["*"]` alone for any account. Missing gives undefined: the entry point
   * then picks the default, which depends on whether the node runs as root (`withDefaultCeiling`).
   */
  private allowedRunAs(): "any" | string[] | undefined {
    const list = this.table.strs("allowed_run_as", { nonEmpty: true });
    if (list === undefined) return undefined;

    if (list.includes("*")) {
      if (list.length > 1) this.table.problems.push(`instance.allowed_run_as: "*" must be the only entry`);
      return "any";
    }

    for (const name of list.filter((entry) => !ACCOUNT_NAME.test(entry)))
      this.table.problems.push(`instance.allowed_run_as has an invalid account name: ${name}`);
    return list;
  }

  private serviceHome(serviceUser: string): string {
    return this.table.absStr("service_home") ?? this.defaults.serviceHome(serviceUser);
  }

  private claudeBin(serviceHome: string): string {
    return this.table.absStr("claude_bin") ?? this.defaults.claudeBin(serviceHome);
  }

  private sshAuthSock(): string | undefined {
    return this.defaults.systemd ? this.table.str("ssh_auth_sock") : undefined;
  }

  private unitDir(scope: "system" | "user", serviceHome: string): string {
    const { systemd } = this.defaults;
    if (!systemd) return "";
    return this.table.absStr("unit_dir") ?? systemd.unitDir(scope, serviceHome);
  }

  private servicePath(serviceHome: string): string {
    const { systemd } = this.defaults;
    return systemd ? (this.table.str("service_path") ?? systemd.servicePath(serviceHome)) : "";
  }
}
