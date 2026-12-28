import type { AgentTransport, InstanceAgent } from "../../ssh";

/** The SSH agent of one instance, as its owner uses it. */
export type WinInstanceAgent = Pick<InstanceAgent, "start" | "stop">;

/** A named pipe for the agent of an instance. The name is known before the pipe is open. */
export interface InstancePipe {
  name: string;
  transport: AgentTransport;
}

export interface WinInstanceAgentsOptions {
  pipe: () => InstancePipe;
  create: (instanceId: string, transport: AgentTransport) => WinInstanceAgent;
  log: (line: string) => void;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The SSH agents of the instances of a Windows node that have SSH requests on. Each start of an instance gets a new pipe
 * with a random name, and the pipe of the start before closes. No other session of the account learns the name from the
 * node, as with the token of the control pipe.
 */
export class WinInstanceAgents {
  /** For each instance, the agent and the end of its start, which never rejects. */
  private readonly agents = new Map<string, { agent: WinInstanceAgent; started: Promise<unknown> }>();

  constructor(private readonly options: WinInstanceAgentsOptions) {}

  /**
   * Opens a new agent and gives the name of its pipe at once. The pipe is open a moment later, long before a session of
   * the instance runs its first command. A failure is one line in the log: `ssh` then finds no agent.
   */
  open(id: string): string {
    void this.close(id);
    const { name, transport } = this.options.pipe();
    const agent = this.options.create(id, transport);
    const started = agent.start().catch((error: unknown) => {
      this.options.log(`ssh agent of ${id}: cannot start: ${messageOf(error)}`);
    });
    this.agents.set(id, { agent, started });
    return name;
  }

  /** Closes the agent of an instance. It waits for a start that still runs, so no pipe is left. It never rejects. */
  async close(id: string): Promise<void> {
    const entry = this.agents.get(id);
    if (!entry) return;
    this.agents.delete(id);
    await entry.started;
    await entry.agent.stop().catch((error: unknown) => {
      this.options.log(`ssh agent of ${id}: cannot stop: ${messageOf(error)}`);
    });
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.agents.keys()].map((id) => this.close(id)));
  }
}
