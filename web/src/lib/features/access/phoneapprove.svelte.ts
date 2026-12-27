import type { QueryClient } from "@tanstack/svelte-query";
import type { AppShell, ApprovalKind } from "../../shared/appshell";
import { sudoOpenPath } from "../sudo";

const FAILED = "The phone could not approve the request.";
const STEP_FAILED = "The approval in Chrome did not finish. The request list shows where it stands.";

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
  /** The app said that this phone is not in the vault: never set up, or it lost its key with the data of the app. */
  needsSetup = $state(false);
  /** The phone is an enrolled sudo device: it approves sudo requests and device changes. */
  sudoSigner = $state(false);
  /** This phone's device id, once the app made its key. */
  kid = $state<string | undefined>(undefined);
  busy = $state("");
  problem = $state("");

  constructor(
    private readonly shell: Pick<AppShell, "phone" | "approve" | "browserStep"> | undefined,
    private readonly client: Pick<QueryClient, "invalidateQueries">,
  ) {
    this.loaded = shell === undefined;
  }

  /** True when the phone can approve sudo requests and device changes here. */
  get sudoReady(): boolean {
    return this.shell !== undefined && this.sudoSigner;
  }

  /** True inside the app shell: authentik's approval page then opens in a Chrome tab, not in the web view. */
  get inShell(): boolean {
    return this.shell !== undefined;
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
      this.needsSetup = !phone.joined;
      this.sudoSigner = phone.sudoSigner === true;
      this.kid = phone.kid;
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

  /**
   * Opens authentik's approval of sudo request or device change [id] in a Chrome tab, logged in for this step (spec
   * 2026-12-16, decision 6). The web view has no passkeys.
   */
  async openStep(id: string): Promise<void> {
    if (!this.shell || this.busy) return;
    this.busy = id;
    this.problem = "";

    try {
      const result = await this.shell.browserStep(sudoOpenPath(id));
      if (result === "failed") this.problem = STEP_FAILED;
    } catch (error) {
      this.problem = error instanceof Error ? error.message : STEP_FAILED;
    } finally {
      this.busy = "";
      await this.client.invalidateQueries({ queryKey: ["sudo"] });
    }
  }
}
