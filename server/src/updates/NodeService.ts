import { HostPlatform } from "../shared/HostPlatform";
import { HttpError } from "../shared/HttpError";
import { VERSION } from "../shared/version";
import type { DefinitionStatus } from "./definition";
import type { parseUpdateRequest } from "./requests";
import { UpdateRefused } from "./updater";
import type { ClientVersion, ClientVersionsLookup, Updater, UpdateReport } from "./updater";

type UpdateRelease = ReturnType<typeof parseUpdateRequest>["release"];

export interface NodeServiceOptions {
  name: string;
  /** Whether the node can clone repositories. The hub shows the clone buttons only then. */
  clone: boolean;
  /** The updater of the process. Without it the node cannot update itself. */
  update?: Updater | undefined;
  clientVersions?: ClientVersionsLookup | undefined;
  definition?: (() => DefinitionStatus | undefined) | undefined;
}

/** What a node says about itself, and the update of the node. The hub asks both of each node. */
export class NodeService {
  constructor(private readonly options: NodeServiceOptions) {}

  /** The answer of `GET /node`. The `clients` field is left out when the versions cannot be read: the hub shows "client not reported", not "no client". */
  async describe() {
    const { name, clone, definition } = this.options;
    const clients = await this.readClients();
    const status = definition?.();

    return {
      ok: true,
      name,
      version: VERSION,
      platform: HostPlatform.current().name,
      clone,
      ...(clients ? { clients } : {}),
      ...(status ? { definition: status } : {}),
    };
  }

  /** Runs the update of the node. The cached client versions are old when client files changed. */
  async update(release: UpdateRelease): Promise<UpdateReport> {
    const { update, clientVersions } = this.options;
    if (!update) throw new HttpError(501, "update is not available on this host");
    const report = await this.run(update, release);
    if (changedClientFiles(report)) clientVersions?.reset?.();
    return report;
  }

  private async readClients(): Promise<ClientVersion[] | undefined> {
    try {
      return (await this.options.clientVersions?.()) ?? [];
    } catch (caught) {
      console.error(`client versions failed: ${caught instanceof Error ? caught.message : String(caught)}`);
      return undefined;
    }
  }

  private async run(update: Updater, release: UpdateRelease): Promise<UpdateReport> {
    try {
      return await update.run(release);
    } catch (caught) {
      if (caught instanceof UpdateRefused) throw new HttpError(caught.status, caught.message);
      console.error(caught);
      // On purpose the message goes back to the caller: an authenticated admin needs the reason in the update report.
      throw new HttpError(500, caught instanceof Error ? caught.message : String(caught));
    }
  }
}

function changedClientFiles(report: UpdateReport): boolean {
  return (
    report.status === "clients-only" ||
    report.status === "restarting" ||
    report.clients.some((clientResult) => clientResult.status === "updated")
  );
}
