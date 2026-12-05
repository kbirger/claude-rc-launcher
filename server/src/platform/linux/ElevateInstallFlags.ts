import type { ElevateInstallOptions } from "../../sudo";

/** A wrong flag. The command exits with 2. */
export class UsageError extends Error {}

const VALUE_FLAGS: readonly string[] = [
  "--issuer",
  "--client-id",
  "--node-name",
  "--key-fingerprint",
  "--key-file",
  "--helper",
];

const LIST_FLAGS: readonly string[] = ["--user", "--approver", "--runas"];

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
    const issuer = this.values.get("--issuer");
    const clientId = this.values.get("--client-id");
    const users = this.lists.get("--user") ?? [];
    const approvers = this.lists.get("--approver") ?? [];
    if (issuer === undefined) throw new UsageError("missing --issuer");
    if (clientId === undefined) throw new UsageError("missing --client-id");
    if (users.length === 0) throw new UsageError("missing --user");
    if (approvers.length === 0) throw new UsageError("missing --approver");
    return { issuer, clientId, users, approvers, interactive: this.interactive, ...this.optionalFields() };
  }

  private optionalFields(): Partial<ElevateInstallOptions> {
    const runAs = this.lists.get("--runas");
    const nodeName = this.values.get("--node-name");
    const keyFingerprint = this.values.get("--key-fingerprint");
    const keyFile = this.values.get("--key-file");
    const helperFile = this.values.get("--helper");

    return {
      ...(this.fixSudoers ? { fixSudoers: true } : {}),
      ...(runAs ? { runAs } : {}),
      ...(nodeName === undefined ? {} : { nodeName }),
      ...(keyFingerprint === undefined ? {} : { keyFingerprint }),
      ...(keyFile === undefined ? {} : { keyFile }),
      ...(helperFile === undefined ? {} : { helperFile }),
    };
  }
}
