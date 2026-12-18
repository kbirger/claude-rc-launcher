import type { AppShell, PhoneStatus, StepResult, SudoEnrolled } from "../../shared/appshell";
import { sudoOpenPath } from "../sudo";

const KEY_STORE: Record<PhoneStatus["keyStore"], string> = {
  strongbox: "in the phone's StrongBox chip",
  tee: "in the phone's secure hardware",
  software: "in the phone's software key store",
  none: "not made yet",
};

const STEP_TEXT: Record<Exclude<StepResult, "done">, string> = {
  cancelled: "Cancelled.",
  failed: "The app could not finish it.",
};

/** The shell calls of the This phone page. */
export type ThisPhoneShell = Pick<
  AppShell,
  "phone" | "push" | "join" | "leave" | "logout" | "sudoEnroll" | "browserStep"
>;

/** The This phone page inside the app shell: the phone's state from the bridge, and the actions that the app runs. */
export class ThisPhoneModel {
  status = $state.raw<PhoneStatus | undefined>(undefined);
  problem = $state("");
  busy = $state(false);
  /** The add of this phone as a sudo device that this page began. */
  enrolled = $state.raw<SudoEnrolled | undefined>(undefined);

  constructor(private readonly shell: ThisPhoneShell) {}

  /** Where the phone keeps its key, as a sentence part. */
  get keyText(): string {
    return KEY_STORE[this.status?.keyStore ?? "none"];
  }

  async load(): Promise<void> {
    await this.#run(async () => {
      this.status = await this.shell.phone();
    });
  }

  async setPush(on: boolean): Promise<void> {
    await this.#run(async () => {
      const now = await this.shell.push(on);
      if (this.status) this.status = { ...this.status, push: now };
      if (now !== on) this.problem = "The phone did not change its notifications.";
    });
  }

  join = () => this.#step(() => this.shell.join());
  leave = () => this.#step(() => this.shell.leave());

  /** Asks the hub to add this phone as a sudo device. The add then waits for one approval. */
  addSudo = () =>
    this.#run(async () => {
      this.enrolled = await this.shell.sudoEnroll();
      this.status = await this.shell.phone();
    });

  /** Approves the add [changeId] of this phone on authentik's page, in a Chrome tab (the web view has no passkeys). */
  approveAdd = (changeId: string) => this.#step(() => this.shell.browserStep(sudoOpenPath(changeId)));

  async logout(): Promise<void> {
    await this.#run(() => this.shell.logout());
  }

  async #step(run: () => Promise<StepResult>): Promise<void> {
    await this.#run(async () => {
      const result = await run();
      if (result !== "done") this.problem = STEP_TEXT[result];
      this.status = await this.shell.phone();
    });
  }

  async #run(action: () => Promise<void>): Promise<void> {
    this.problem = "";
    this.busy = true;

    try {
      await action();
    } catch (error) {
      this.problem = error instanceof Error ? error.message : "The app failed.";
    } finally {
      this.busy = false;
    }
  }
}
