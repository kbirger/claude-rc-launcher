import type { NewInitial } from "./trustprompt";

/**
 * Keeps count of the prompts that come late to the New dialog: a 428 that comes while the dialog is open hands in a
 * new `initial`. The dialog needs to know which prompt it has applied, whether one came after the clone view opened,
 * and whether the folder of a finished clone is still loading.
 */
export class LatePromptLog {
  #applied: NewInitial | undefined;
  #count = 0;
  #countAtCloneOpen = 0;
  /** True from the end of a clone until the listing of its folder has loaded. */
  loadingCloned = false;

  constructor(first: NewInitial | undefined) {
    this.#applied = first;
  }

  /** Records `next` and says whether it is a new prompt to apply. A value that goes away (undefined) is not. */
  accept(next: NewInitial | undefined): next is NewInitial {
    if (next === this.#applied) return false;
    this.#applied = next;
    if (!next) return false;
    this.#count++;
    return true;
  }

  markCloneOpen() {
    this.#countAtCloneOpen = this.#count;
  }

  /** True when a late prompt came after the clone view opened. */
  get cameDuringClone(): boolean {
    return this.#count !== this.#countAtCloneOpen;
  }
}
