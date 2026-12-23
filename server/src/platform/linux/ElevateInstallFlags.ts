import type { DeviceInstallInput, ElevateInstallOptions } from "../../sudo";

/** A wrong flag. The command exits with 2. */
export class UsageError extends Error {}

const VALUE_FLAGS: readonly string[] = [
  "--issuer",
  "--client-id",
  "--node-name",
  "--key-fingerprint",
  "--key-file",
  "--helper",
  "--service-user",
];

/** The value flags that fill one optional string field of the options each. */
const OPTIONAL_VALUE_FIELDS = {
  "--node-name": "nodeName",
  "--key-fingerprint": "keyFingerprint",
  "--key-file": "keyFile",
  "--helper": "helperFile",
  "--service-user": "serviceUser",
} as const satisfies Record<string, keyof ElevateInstallOptions>;

const DEVICE_GROUP_FLAGS: readonly string[] = ["--device-fingerprint", "--device-name", "--device-approver"];
const LIST_FLAGS: readonly string[] = ["--user", "--approver", "--runas", "--device-key", ...DEVICE_GROUP_FLAGS];
/** The flags that only mean something with an authentik issuer. */
const AUTHENTIK_FLAGS: readonly string[] = ["--client-id", "--approver", "--key-fingerprint", "--key-file"];

/** The name of a flag, without the value of the `--flag=value` spelling. */
function flagNameOf(arg: string): string {
  const equals = arg.indexOf("=");
  return arg.startsWith("--") && equals > 0 ? arg.slice(0, equals) : arg;
}

/**
 * Reads the flags of `elevate install`. A flag that is wrong, repeated (when it is not a list) or without a value is a
 * usage error.
 */
export class ElevateInstallFlags {
  private readonly values = new Map<string, string>();
  private readonly lists = new Map<string, string[]>();
  private interactive = false;
  private fixSudoers = false;

  static parse(args: string[]): ElevateInstallOptions {
    const flags = new ElevateInstallFlags();
    flags.readAll(args);
    return flags.options();
  }

  private readAll(args: string[]): void {
    let index = 0;

    while (index < args.length) {
      index = this.readFrom(args, index);
    }
  }

  /** Reads the argument at `index` (with its value, when the value is the next argument). Gives the next index. */
  private readFrom(args: string[], index: number): number {
    const arg = args[index] ?? "";
    const flag = flagNameOf(arg);
    const spelledWithEquals = flag !== arg;
    if (!spelledWithEquals && this.readSwitch(flag)) return index + 1;
    if (!LIST_FLAGS.includes(flag) && !VALUE_FLAGS.includes(flag)) throw new UsageError(`unknown argument ${arg}`);

    if (spelledWithEquals) {
      this.store(flag, arg.slice(flag.length + 1));
      return index + 1;
    }

    return this.readNextValue(args, index, flag);
  }

  /** Reads the value of `flag` from the argument after it. Gives the next index. */
  private readNextValue(args: string[], index: number, flag: string): number {
    if (index + 1 >= args.length) throw new UsageError(`${flag} needs a value`);
    this.store(flag, args[index + 1] ?? "");
    return index + 2;
  }

  /** Reads a flag that has no value. Gives false when `flag` is not one. */
  private readSwitch(flag: string): boolean {
    if (flag === "--interactive") this.interactive = true;
    else if (flag === "--fix-sudoers") this.fixSudoers = true;
    else return false;
    return true;
  }

  private store(flag: string, value: string): void {
    if (LIST_FLAGS.includes(flag)) {
      this.lists.set(flag, [...(this.lists.get(flag) ?? []), value]);
      return;
    }

    if (this.values.has(flag)) throw new UsageError(`${flag} was given twice`);
    this.values.set(flag, value);
  }

  private options(): ElevateInstallOptions {
    const devices = this.devices();
    const authentik = this.authentik(devices.length > 0);
    const users = this.lists.get("--user") ?? [];
    if (users.length === 0) throw new UsageError("missing --user");
    const approvers = this.approvers(authentik !== undefined);

    return {
      ...authentik,
      ...(approvers.length > 0 ? { approvers } : {}),
      ...(devices.length > 0 ? { devices } : {}),
      users,
      interactive: this.interactive,
      ...this.optionalFields(),
    };
  }

  /** The authentik approvers. The authentik signer needs at least one. */
  private approvers(hasAuthentik: boolean): string[] {
    const approvers = this.lists.get("--approver") ?? [];
    if (hasAuthentik && approvers.length === 0) throw new UsageError("missing --approver");
    return approvers;
  }

  /**
   * The issuer and the client id, or `undefined` when authentik is not a signer. The authentik flags come together:
   * a flag of them without `--issuer` is an error, and so is `--issuer` without `--client-id`.
   */
  private authentik(hasDevices: boolean): { issuer: string; clientId: string } | undefined {
    const issuer = this.values.get("--issuer");

    if (issuer === undefined) {
      const stray = AUTHENTIK_FLAGS.find((flag) => this.values.has(flag) || this.lists.has(flag));
      if (stray) throw new UsageError(`${stray} needs --issuer: the authentik flags come together`);
      if (!hasDevices) throw new UsageError("missing --issuer (or a device: --device-key)");
      return undefined;
    }

    const clientId = this.values.get("--client-id");
    if (clientId === undefined) throw new UsageError("missing --client-id");
    return { issuer, clientId };
  }

  /** The devices. The nth `--device-fingerprint`, `--device-name` and `--device-approver` belong to the nth key. */
  private devices(): DeviceInstallInput[] {
    const keys = this.lists.get("--device-key") ?? [];

    for (const flag of DEVICE_GROUP_FLAGS) this.checkGroupCount(flag, keys.length);
    return keys.map((keyFile, index) => this.deviceAt(keyFile, index));
  }

  /** A flag of the device group is given once for each key, or not at all. */
  private checkGroupCount(flag: string, keyCount: number): void {
    const count = this.lists.get(flag)?.length ?? 0;
    if (count === 0) return;
    if (keyCount === 0) throw new UsageError(`${flag} needs --device-key`);

    if (count !== keyCount) {
      throw new UsageError(
        `${flag} was given ${count} ${count === 1 ? "time" : "times"}, and --device-key ${keyCount}: give each device all of its flags, or none of them`,
      );
    }
  }

  private deviceAt(keyFile: string, index: number): DeviceInstallInput {
    const fingerprint = this.lists.get("--device-fingerprint")?.[index];
    const name = this.lists.get("--device-name")?.[index];
    const approver = this.lists.get("--device-approver")?.[index];

    return {
      keyFile,
      ...(fingerprint === undefined ? {} : { fingerprint }),
      ...(name === undefined ? {} : { name }),
      ...(approver === undefined ? {} : { approver }),
    };
  }

  private optionalFields(): Partial<ElevateInstallOptions> {
    const runAs = this.lists.get("--runas");
    const fields: Partial<ElevateInstallOptions> = {
      ...(this.fixSudoers ? { fixSudoers: true } : {}),
      ...(runAs ? { runAs } : {}),
    };

    for (const [flag, field] of Object.entries(OPTIONAL_VALUE_FIELDS)) {
      const value = this.values.get(flag);
      if (value !== undefined) fields[field] = value;
    }

    return fields;
  }
}
