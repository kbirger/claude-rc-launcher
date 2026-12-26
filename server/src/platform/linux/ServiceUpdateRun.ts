import path from "node:path";
import type { AuthentikBlueprintSettings } from "../../config";
import { ELEVATE_HELPER_PATH } from "../../sudo";
import {
  CLIENT,
  downloadAsset,
  installWithBackup,
  ReleaseError,
  restorePrevious,
  sha256,
  UpdateRefused,
} from "../../updates";
import type { ClientResult, ComponentResult, UpdateReport, UpdateReporter } from "../../updates";
import { applyBlueprint, fetchBlueprint } from "./authentikupdate";
import type { Blueprint, BlueprintIo } from "./authentikupdate";
import type { BlueprintRecheck } from "./BlueprintRecheck";
import { clientsOf } from "./clientsearch";
import { ClientUpdate } from "./ClientUpdate";
import { fetchHelper, installHelper } from "./elevateupdate";
import { binaryVersion, SERVICE_UNIT, STAY_ACTIVE_SECONDS, watchdogScript } from "./installedservice";
import type { UpdateEnv } from "./update";

/** The hub waits 180 seconds for an update (`UPDATE_TIMEOUT_MS` in hosts/api/constants.ts). The read-back stops well before. */
const HUB_BUDGET_MS = 150_000;
const READ_BACK_MAX_MS = 90_000;
/** The read-back always gets this much, so that it reads authentik once. */
const READ_BACK_MIN_MS = 5_000;

/** The time that the authentik read-back may use, after `elapsedMs` of the update: min(90 s, 150 s minus elapsed), at least 5 s. */
export const readBackLimit = (elapsedMs: number): number =>
  Math.max(READ_BACK_MIN_MS, Math.min(READ_BACK_MAX_MS, HUB_BUDGET_MS - elapsedMs));

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The helper result of a user-scope update: the helper is a root binary. The command names the full path of the
 * launcher, because sudo does not search the account's `~/.local/bin`.
 */
const helperNeedsRoot = (bin: string): ComponentResult => ({
  status: "skipped",
  detail: `the helper needs root. Run: sudo ${bin} elevate update`,
});

/** Ends the run with a report of status `failed`. */
class UpdateFailure extends Error {}

type ClientDownload = { binary: Uint8Array } | { error: string };

/** One update of the machine: the client copies first, then the helper, the authentik blueprint and the service. */
export class ServiceUpdateRun {
  private readonly from: string;
  private readonly started: number;
  private readonly clients: ClientResult[] = [];
  private readonly clientUpdate: ClientUpdate;
  private helper: ComponentResult | undefined;
  private authentik: ComponentResult | undefined;
  private blueprint: Blueprint | undefined;
  private blueprintError: string | undefined;

  constructor(
    private readonly env: UpdateEnv,
    private readonly reporter: UpdateReporter,
    private readonly release: string | undefined,
    /** The later checks of authentik. Missing on a machine without the authentik settings. */
    private readonly recheck?: BlueprintRecheck,
  ) {
    this.from = env.version;
    this.started = env.blueprintIo?.now() ?? Date.now();
    this.clientUpdate = new ClientUpdate(env, reporter);
  }

  /** The service binary of the layout. */
  private get bin(): string {
    return this.env.layout.bin;
  }

  private readonly logLine = (line: string): void => {
    this.reporter.log(line);
  };

  /** Throws UpdateRefused for a machine it does not take. Every other failure is a report with status `failed`. */
  async execute(): Promise<UpdateReport> {
    const cpu = this.supportedCpu();

    try {
      return await this.updateEverything(cpu);
    } catch (error) {
      if (error instanceof UpdateFailure) return this.failed(error.message);
      throw error;
    }
  }

  private supportedCpu(): "x64" | "arm64" {
    const cpu = this.env.arch === "x64" || this.env.arch === "arm64" ? this.env.arch : undefined;
    if (!cpu) throw new UpdateRefused(409, `unsupported CPU architecture: ${this.env.arch}`);
    return cpu;
  }

  private async updateEverything(cpu: "x64" | "arm64"): Promise<UpdateReport> {
    const service = await this.downloadService(cpu);
    this.reporter.step({ step: "verifying" });
    this.reporter.log("sha256 matches SHA256SUMS");
    const helperBinary = await this.fetchHelperBinary(cpu);
    await this.fetchAuthentikBlueprint();
    await this.updateClients(cpu);
    this.installHelperBinary(helperBinary);
    await this.applyAuthentikBlueprint();
    const current = this.reportIfServiceIsCurrent(service);
    return current ?? this.installService(service);
  }

  private failed(error: string): UpdateReport {
    this.reporter.step({ step: "failed", detail: error });
    this.reporter.log(error);
    return { status: "failed", from: this.from, clients: this.clients, ...this.components(), error };
  }

  private components(): { helper?: ComponentResult; authentik?: ComponentResult } {
    return {
      ...(this.helper ? { helper: this.helper } : {}),
      ...(this.authentik ? { authentik: this.authentik } : {}),
    };
  }

  private async downloadService(cpu: "x64" | "arm64"): Promise<Uint8Array> {
    this.reporter.step({ step: "downloading" });
    this.reporter.log(`downloading claude-rc-launcher-linux-${cpu}`);

    try {
      return await downloadAsset(this.env, `claude-rc-launcher-linux-${cpu}`, this.release);
    } catch (error) {
      if (error instanceof ReleaseError) throw new UpdateFailure(error.message);
      throw error;
    }
  }

  /**
   * The helper of the same release, only on a node where `elevate install` put one. A user-scope service does not
   * choose the bytes of a root binary: it skips the helper, and root updates it with `elevate update`.
   */
  private async fetchHelperBinary(cpu: "x64" | "arm64"): Promise<Uint8Array | undefined> {
    if (this.env.layout.scope === "user") {
      if (this.env.exists(ELEVATE_HELPER_PATH)) this.skipHelper();
      return undefined;
    }

    try {
      const helperBinary = await fetchHelper(this.env, cpu, this.release);
      if (helperBinary) this.reporter.log("downloaded claude-rc-elevate; sha256 matches SHA256SUMS");
      return helperBinary;
    } catch (error) {
      if (!(error instanceof ReleaseError)) throw error;
      this.helper = { status: "failed", error: error.message };
      throw new UpdateFailure(error.message);
    }
  }

  /** The helper result and log line of a user-scope update, which leaves the root helper to `elevate update`. */
  private skipHelper(): void {
    this.helper = helperNeedsRoot(this.bin);
    this.reporter.log(`claude-rc-elevate: ${this.helper.detail ?? "skipped"}`);
  }

  /**
   * The authentik blueprint, only on the authentik host. A failure here never stops the update: authentik is not the
   * agent, so it only shows in the report.
   */
  private async fetchAuthentikBlueprint(): Promise<void> {
    if (!this.env.authentik) return;

    try {
      this.blueprint = await fetchBlueprint(this.env, this.release);
      this.reporter.log("downloaded the authentik blueprint; sha256 matches SHA256SUMS");
    } catch (error) {
      if (!(error instanceof ReleaseError)) throw error;
      this.blueprintError = `the authentik blueprint could not be downloaded: ${error.message}`;
      this.reporter.log(this.blueprintError);
    }
  }

  /** The client copies, before the helper and the service. */
  private async updateClients(cpu: "x64" | "arm64"): Promise<void> {
    const paths = clientsOf(this.env);
    if (paths.length === 0) return;
    this.reporter.log(`downloading ${CLIENT}-linux-${cpu}`);
    const download = await this.downloadClient(cpu);
    for (const item of paths) this.clients.push(this.updateClient(item, download));
  }

  private async downloadClient(cpu: "x64" | "arm64"): Promise<ClientDownload> {
    try {
      const binary = await downloadAsset(this.env, `${CLIENT}-linux-${cpu}`, this.release);
      this.reporter.log("sha256 matches SHA256SUMS");
      return { binary };
    } catch (caught) {
      if (!(caught instanceof ReleaseError)) throw caught;
      this.reporter.log(caught.message);
      return { error: caught.message };
    }
  }

  private updateClient(item: string, download: ClientDownload): ClientResult {
    this.reporter.step({ step: "installing-client", client: item });
    if (!("binary" in download)) return { path: item, status: "failed", error: download.error };
    const result = this.clientUpdate.update(item, download.binary);
    if (result.status === "failed") this.reporter.log(`${item}: ${result.error}`);
    return result;
  }

  /** The helper, before the service. A failure stops the update here, and the clients stay installed. */
  private installHelperBinary(helperBinary: Uint8Array | undefined): void {
    if (!helperBinary) return;
    this.reporter.step({ step: "installing-helper" });
    this.helper = installHelper(this.env, helperBinary, this.release, this.logLine);
    if (this.helper.status === "failed") throw new UpdateFailure(`the helper update failed: ${this.helper.error}`);
  }

  /** The authentik blueprint, after the helper and before the service. It never fails the update. */
  private async applyAuthentikBlueprint(): Promise<void> {
    const settings = this.env.authentik;
    if (!settings) return;
    // This read-back takes the place of the checks that the update before left behind.
    this.recheck?.cancel();
    this.reporter.step({ step: "applying-authentik" });

    try {
      this.authentik = await this.blueprintResult(settings);
    } catch (error) {
      this.authentik = { status: "failed", error: message(error) };
    }

    if (this.authentik.status === "failed") this.reporter.log(`authentik: ${this.authentik.error ?? "failed"}`);
  }

  private blueprintResult(settings: AuthentikBlueprintSettings): Promise<ComponentResult> {
    const io: BlueprintIo | undefined = this.env.blueprintIo;

    if (!this.blueprint || !io) {
      const error = this.blueprintError ?? "the authentik blueprint step has no disk and network";
      return Promise.resolve({ status: "failed", error });
    }

    const limit = readBackLimit(io.now() - this.started);
    return applyBlueprint(io, settings, this.blueprint, {
      log: this.logLine,
      limitMs: limit,
      checkLater: (file) => this.recheck?.begin(file),
    });
  }

  /** The report of a run that has nothing to do for the service, or undefined when the service must be replaced. */
  private reportIfServiceIsCurrent(service: Uint8Array): UpdateReport | undefined {
    if (sha256(this.env.readFile(this.bin)) !== sha256(service)) return undefined;
    const clientErrors = this.clientErrors();
    if (clientErrors.length > 0) throw new UpdateFailure(`the client update failed: ${clientErrors.join("; ")}`);
    this.reporter.step({ step: "up-to-date" });
    this.reporter.log("the service binary is up to date");
    return {
      status: this.somethingWasUpdated() ? "clients-only" : "up-to-date",
      from: this.from,
      clients: this.clients,
      ...this.components(),
    };
  }

  private clientErrors(): string[] {
    return this.clients
      .filter((clientResult) => clientResult.status === "failed")
      .map((clientResult) => `${clientResult.path}: ${clientResult.error}`);
  }

  private somethingWasUpdated(): boolean {
    return this.clients.some((clientResult) => clientResult.status === "updated") || this.helper?.status === "updated";
  }

  private installService(service: Uint8Array): UpdateReport {
    this.reporter.step({ step: "installing" });

    try {
      installWithBackup(this.env, this.bin, service);
    } catch (error) {
      if (error instanceof ReleaseError) throw new UpdateFailure(error.message);
      throw error;
    }

    this.reporter.log(`renamed the old binary to ${path.basename(this.bin)}.prev`);
    const to = binaryVersion(this.env, this.bin, "claude-rc-launcher");
    if (to === undefined) throw this.rollBack("the new service binary did not answer --version");
    this.reporter.log(`new binary answers ${to}`);
    this.reporter.step({ step: "restarting", to });
    this.startWatchdog();
    return { status: "restarting", from: this.from, to, clients: this.clients, ...this.components() };
  }

  private startWatchdog(): void {
    this.reporter.log("starting the watchdog");

    try {
      this.env.startWatchdog(
        watchdogScript({
          bin: this.bin,
          unit: SERVICE_UNIT,
          waitSeconds: STAY_ACTIVE_SECONDS,
          userScope: this.env.layout.scope === "user",
        }),
      );
    } catch (error) {
      throw this.rollBack(`the watchdog did not start: ${message(error)}`);
    }
  }

  private rollBack(why: string): UpdateFailure {
    return new UpdateFailure(
      restorePrevious(this.env, this.bin)
        ? `${why}. The previous service binary was restored`
        : `${why}, and ${this.bin}.prev could not be restored`,
    );
  }
}
