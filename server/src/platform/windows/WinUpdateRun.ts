import { win32 } from "node:path";
import { downloadAsset, ReleaseError, sha256 } from "../../updates";
import type { ClientResult, ComponentResult, UpdateReport, UpdateReporter } from "../../updates";
import type { WinUpdateEnv } from "./update";
import {
  BY_HAND,
  BY_HAND_HELPER,
  ELEVATE_HELPER_EXE,
  PENDING_FILE,
  pendingPath,
  WIN_ASSET,
  WIN_CLIENT_ASSET,
  WIN_ELEVATE_ASSET,
} from "./updatefiles";
import { WinClientUpdate } from "./WinClientUpdate";
import { WinElevateUpdate } from "./WinElevateUpdate";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Ends the run with a report of status `failed`. */
class UpdateFailure extends Error {}

type ClientDownload = { binary: Uint8Array } | { error: string };

/** One update of a Windows node: the client copies first, then the elevate helper, then the service binary. */
export class WinUpdateRun {
  private readonly from: string;
  private readonly clients: ClientResult[] = [];
  private readonly clientUpdate: WinClientUpdate;
  private helper: ComponentResult | undefined;

  constructor(
    private readonly env: WinUpdateEnv,
    private readonly reporter: UpdateReporter,
    private readonly release: string | undefined,
  ) {
    this.from = env.version;
    this.clientUpdate = new WinClientUpdate(env, reporter);
  }

  /** Every failure is a report with status `failed`. */
  async execute(): Promise<UpdateReport> {
    try {
      return await this.updateEverything();
    } catch (error) {
      if (error instanceof UpdateFailure) return this.failed(error.message);
      throw error;
    }
  }

  private async updateEverything(): Promise<UpdateReport> {
    const binary = await this.downloadService();
    this.reporter.step({ step: "verifying" });
    this.reporter.log("sha256 matches SHA256SUMS");
    await this.updateClients();
    await this.updateHelper();
    return this.reportIfServiceIsCurrent(binary) ?? this.installService(binary);
  }

  private failed(error: string): UpdateReport {
    this.reporter.step({ step: "failed", detail: error });
    this.reporter.log(error);
    return { status: "failed", from: this.from, clients: this.clients, ...this.components(), error };
  }

  private components(): { helper?: ComponentResult } {
    return this.helper ? { helper: this.helper } : {};
  }

  /**
   * The elevate helper, only where install.ps1 -Sudo registered the service. A failure leaves the helper as it was:
   * the report says so, and the node binary is still updated (the helper speaks the same version 2 requests).
   */
  private async updateHelper(): Promise<void> {
    try {
      const path = await this.env.elevate.helperPath();
      if (path !== undefined) this.helper = await this.replaceHelper(path);
    } catch (error) {
      this.helper = { status: "failed", error: `${message(error)}. ${BY_HAND_HELPER}` };
    }

    if (this.helper?.status === "failed") this.reporter.log(`the helper update failed: ${this.helper.error}`);
  }

  /** The service manager names the program, so the path must name the helper before anything is written there. */
  private async replaceHelper(path: string): Promise<ComponentResult> {
    if (win32.basename(path).toLowerCase() !== ELEVATE_HELPER_EXE)
      throw new Error(`${path} is not named ${ELEVATE_HELPER_EXE}, so it is not touched`);
    const binary = await this.downloadHelper();
    this.reporter.step({ step: "installing-helper" });

    const log = (line: string) => {
      this.reporter.log(line);
    };

    return new WinElevateUpdate(this.env, this.env.elevate, path, log).update(binary);
  }

  private async downloadHelper(): Promise<Uint8Array> {
    this.reporter.log(`downloading ${WIN_ELEVATE_ASSET}`);

    try {
      const binary = await downloadAsset(this.env, WIN_ELEVATE_ASSET, this.release);
      this.reporter.log("sha256 matches SHA256SUMS");
      return binary;
    } catch (error) {
      if (!(error instanceof ReleaseError)) throw error;
      throw new Error(`helper asset: ${error.message}`);
    }
  }

  private async downloadService(): Promise<Uint8Array> {
    this.reporter.step({ step: "downloading" });
    this.reporter.log(`downloading ${WIN_ASSET}`);

    try {
      return await downloadAsset(this.env, WIN_ASSET, this.release);
    } catch (error) {
      if (error instanceof ReleaseError) throw new UpdateFailure(error.message);
      throw error;
    }
  }

  /** The client copies, before the service. A failure here is reported and does not stop the service update. */
  private async updateClients(): Promise<void> {
    const paths = this.env.clients();
    if (paths.length === 0) return;
    this.reporter.log(`downloading ${WIN_CLIENT_ASSET}`);
    const download = await this.downloadClient();
    for (const path of paths) this.clients.push(this.updateClient(path, download));
  }

  private async downloadClient(): Promise<ClientDownload> {
    try {
      const binary = await downloadAsset(this.env, WIN_CLIENT_ASSET, this.release);
      this.reporter.log("sha256 matches SHA256SUMS");
      return { binary };
    } catch (caught) {
      if (!(caught instanceof ReleaseError)) throw caught;
      const error = `client asset: ${caught.message}. ${BY_HAND}`;
      this.reporter.log(error);
      return { error };
    }
  }

  private updateClient(path: string, download: ClientDownload): ClientResult {
    this.reporter.step({ step: "installing-client", client: path });
    if (!("binary" in download)) return { path, status: "failed", error: download.error };
    const result = this.clientUpdate.update(path, download.binary);
    if (result.status === "failed") this.reporter.log(`${path}: ${result.error}`);
    return result;
  }

  /** The report of a run that has nothing to do for the service, or undefined when the service must be replaced. */
  private reportIfServiceIsCurrent(binary: Uint8Array): UpdateReport | undefined {
    if (sha256(this.env.readFile(this.env.execPath)) !== sha256(binary)) return undefined;

    const clientErrors = this.clients
      .filter((clientResult) => clientResult.status === "failed")
      .map((clientResult) => `${clientResult.path}: ${clientResult.error}`);
    if (clientErrors.length > 0) throw new UpdateFailure(`the client update failed: ${clientErrors.join("; ")}`);
    this.reporter.step({ step: "up-to-date" });
    this.reporter.log("the service binary is up to date");
    const updated =
      this.clients.some((clientResult) => clientResult.status === "updated") || this.helper?.status === "updated";
    return {
      status: updated ? "clients-only" : "up-to-date",
      from: this.from,
      clients: this.clients,
      ...this.components(),
    };
  }

  private installService(binary: Uint8Array): UpdateReport {
    this.reporter.step({ step: "installing" });
    const fresh = `${this.env.execPath}.new`;

    try {
      return this.swapService(binary, fresh);
    } catch (error) {
      if (error instanceof UpdateFailure) throw error;
      this.env.remove(fresh);
      throw new UpdateFailure(message(error));
    }
  }

  /** Writes the new file, swaps it in with two renames, writes the marker and schedules the exit. */
  private swapService(binary: Uint8Array, fresh: string): UpdateReport {
    const exe = this.env.execPath;
    const prev = `${exe}.prev`;
    // The new file is a separate file, so it can be run before anything is replaced.
    this.env.writeFile(fresh, binary);
    const to = this.env.versionOf(fresh);

    if (to === undefined) {
      this.env.remove(fresh);
      throw new UpdateFailure("the new binary did not answer --version. Nothing was installed");
    }

    this.reporter.log(`new binary answers ${to}`);
    this.env.rename(exe, prev);
    this.swapIn(fresh, prev);
    this.reporter.log(`renamed the old binary to ${win32.basename(prev)}`);
    this.writeMarker(to, prev);
    this.reporter.step({ step: "restarting", to });
    this.reporter.log("restarting in 2 seconds");
    this.env.scheduleExit();
    return { status: "restarting", from: this.from, to, clients: this.clients, ...this.components() };
  }

  private swapIn(fresh: string, prev: string): void {
    try {
      this.env.rename(fresh, this.env.execPath);
    } catch (error) {
      const restored = this.tryRestore(prev);
      this.env.remove(fresh);
      throw new UpdateFailure(
        `installing the new binary failed: ${message(error)}. ${restored ? "The previous binary is in place" : `${prev} could not be put back`}`,
      );
    }
  }

  /** The marker that tells the new agent to confirm the update, and the launcher to roll back if it does not stay up. */
  private writeMarker(to: string, prev: string): void {
    const marker = JSON.stringify({ from: this.from, to, at: this.env.now().toISOString(), starts: 0 });

    try {
      this.env.writeFile(pendingPath(this.env.dataDir), new TextEncoder().encode(marker));
    } catch (error) {
      const restored = this.tryRestore(prev);
      throw new UpdateFailure(
        `cannot write ${PENDING_FILE}: ${message(error)}. ${restored ? "The previous binary was restored" : `${prev} could not be put back`}`,
      );
    }
  }

  /** Puts `<exe>.prev` back over `<exe>`. The new file is not running yet, so this is allowed. */
  private tryRestore(prev: string): boolean {
    try {
      this.env.rename(prev, this.env.execPath);
      return true;
    } catch {
      return false;
    }
  }
}
