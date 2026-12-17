import type { QueryClient } from "@tanstack/svelte-query";
import type { AppShell } from "../../shared/appshell";

const FAILED = "The phone could not approve the request.";

/**
 * Approvals with this phone inside the app shell (spec 2026-12-16, decision 5). The app loads the request itself, shows
 * its own prompt over what it decoded, and signs after the screen lock: the page only names the request.
 */
export class PhoneApprover {
  /** Whether the app has answered, so that a notification link can wait for it. */
  loaded = $state(false);
  joined = $state(false);
  busy = $state("");
  problem = $state("");

  constructor(
    private readonly shell: Pick<AppShell, "phone" | "approve"> | undefined,
    private readonly client: Pick<QueryClient, "invalidateQueries">,
  ) {
    this.loaded = shell === undefined;
  }

  /** True when the phone can approve SSH requests here. */
  get ready(): boolean {
    return this.shell !== undefined && this.joined;
  }

  async load(): Promise<void> {
    if (!this.shell) return;

    try {
      this.joined = (await this.shell.phone()).joined;
    } catch {
      this.joined = false;
    } finally {
      this.loaded = true;
    }
  }

  async approve(grantId: string): Promise<void> {
    if (!this.shell || this.busy) return;
    this.busy = grantId;
    this.problem = "";

    try {
      const result = await this.shell.approve("ssh", grantId);
      if (result === "failed") this.problem = FAILED;
    } catch (error) {
      this.problem = error instanceof Error ? error.message : FAILED;
    } finally {
      this.busy = "";
      await this.client.invalidateQueries({ queryKey: ["ssh"] });
    }
  }
}
