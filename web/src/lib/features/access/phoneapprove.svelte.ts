import type { QueryClient } from "@tanstack/svelte-query";
import type { AppShell, ApprovalKind } from "../../shared/appshell";

const FAILED = "The phone could not approve the request.";

/** The queries that an approval of each kind changes. */
const QUERY_ROOT: Record<ApprovalKind, string> = { ssh: "ssh", sudo: "sudo", "device-change": "sudo" };

/**
 * Approvals with this phone inside the app shell (spec 2026-12-16, decision 5). The app loads the request itself, shows
 * its own prompt over what it decoded, and signs after the screen lock: the page only names the request.
 */
export class PhoneApprover {
  /** Whether the app has answered, so that a notification link can wait for it. */
  loaded = $state(false);
  joined = $state(false);
  /** The phone is an enrolled sudo device: it approves sudo requests and device changes. */
  sudoSigner = $state(false);
  busy = $state("");
  problem = $state("");

  constructor(
    private readonly shell: Pick<AppShell, "phone" | "approve"> | undefined,
    private readonly client: Pick<QueryClient, "invalidateQueries">,
  ) {
    this.loaded = shell === undefined;
  }

  /** True when the phone can approve sudo requests and device changes here. */
  get sudoReady(): boolean {
    return this.shell !== undefined && this.sudoSigner;
  }

  /** True when the phone can approve SSH requests here. */
  get ready(): boolean {
    return this.shell !== undefined && this.joined;
  }

  async load(): Promise<void> {
    if (!this.shell) return;

    try {
      const phone = await this.shell.phone();
      this.joined = phone.joined;
      this.sudoSigner = phone.sudoSigner === true;
    } catch {
      this.joined = false;
      this.sudoSigner = false;
    } finally {
      this.loaded = true;
    }
  }

  /** Approves request [id] of [kind] with the phone. */
  async approve(id: string, kind: ApprovalKind = "ssh"): Promise<void> {
    if (!this.shell || this.busy) return;
    this.busy = id;
    this.problem = "";

    try {
      const result = await this.shell.approve(kind, id);
      if (result === "failed") this.problem = FAILED;
    } catch (error) {
      this.problem = error instanceof Error ? error.message : FAILED;
    } finally {
      this.busy = "";
      await this.client.invalidateQueries({ queryKey: [QUERY_ROOT[kind]] });
    }
  }
}
