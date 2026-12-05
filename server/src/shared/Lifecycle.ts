/** A long-lived part of the process with work to start, to stop, or both. */
export interface Part {
  start?(): void | Promise<void>;
  stop?(): void;
}

export interface LifecyclePlan<Name extends string> {
  parts: Record<Name, Part>;
  startOrder: readonly Name[];
  stopOrder: readonly Name[];
}

/** Starts and stops the parts of a process. The two orders are separate: a stop order is not always the reverse. */
export class Lifecycle<Name extends string> {
  private readonly plan: LifecyclePlan<Name>;

  /** Refuses a part with a `start` or a `stop` that the order of that method does not name. */
  constructor(plan: LifecyclePlan<Name>) {
    for (const [name, part] of Object.entries<Part>(plan.parts)) {
      const unstarted = part.start && !(plan.startOrder as readonly string[]).includes(name);
      const unstopped = part.stop && !(plan.stopOrder as readonly string[]).includes(name);

      if (unstarted || unstopped) throw new Error(`no ${unstarted ? "start" : "stop"} order names the part ${name}`);
    }

    this.plan = plan;
  }

  /** Starts each part in turn, and waits for each one. */
  async start(): Promise<void> {
    for (const name of this.plan.startOrder) await this.plan.parts[name].start?.();
  }

  stop(): void {
    for (const name of this.plan.stopOrder) this.plan.parts[name].stop?.();
  }
}
