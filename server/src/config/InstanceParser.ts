import type { Config, ConfigDefaults } from "./parse";
import type { Tbl } from "./Tbl";

/** The fields of `Config` that come from the `[instance]` table. */
export type InstanceSettings = Pick<
  Config,
  | "roots"
  | "scope"
  | "unitDir"
  | "serviceUser"
  | "serviceHome"
  | "servicePath"
  | "sshAuthSock"
  | "claudeBin"
  | "claudeRcArgs"
  | "namePrefix"
  | "installSkill"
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
    const serviceHome = this.serviceHome(serviceUser);
    const unitDir = this.unitDir(scope, serviceHome);
    const roots = this.table.strs("roots", { abs: true, nonEmpty: true }) ?? [serviceHome];
    const claudeBin = this.claudeBin(serviceHome);
    const claudeRcArgs = this.table.strs("claude_rc_args") ?? ["--spawn", "same-dir"];
    const servicePath = this.servicePath(serviceHome);
    const sshAuthSock = this.sshAuthSock();
    const namePrefix = this.table.str("name_prefix") ?? "";
    const installSkill = this.table.bool("install_skill") ?? true;
    this.table.finish();

    return {
      roots,
      scope,
      unitDir,
      serviceUser,
      serviceHome,
      servicePath,
      sshAuthSock,
      claudeBin,
      claudeRcArgs,
      namePrefix,
      installSkill,
    };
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
