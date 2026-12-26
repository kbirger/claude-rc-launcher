import { AgentServer } from "./AgentServer";
import type { AgentSession } from "./AgentServer";
import type { AgentTransport } from "./agenttransport";
import { InstanceSession } from "./InstanceSession";
import type { InstanceSessionOptions } from "./InstanceSession";

export interface InstanceAgentOptions extends InstanceSessionOptions {
  /** Where the agent listens. The endpoint belongs to the instance. */
  transport: AgentTransport;
}

/**
 * The SSH agent of one instance. It runs as long as the instance can send SSH requests. A plain `ssh <target>` uses it:
 * the first login asks the owner and waits, and later logins use the grant. It holds public keys only, and the hub
 * makes each signature. InstanceSession.ts has the rules of one connection.
 */
export class InstanceAgent {
  private readonly server: AgentServer;
  private readonly sessions = new Set<InstanceSession>();

  constructor(private readonly options: InstanceAgentOptions) {
    this.server = new AgentServer(options.transport, () => this.open());
  }

  /** Listens and returns the path for the client: a socket file or a pipe name. */
  start(): Promise<string> {
    return this.server.start();
  }

  /** Fails the logins that wait, closes every connection and removes the endpoint. */
  async stop(): Promise<void> {
    // First the sessions: a transport can close without a word to them.
    for (const session of this.sessions) session.closed();
    this.sessions.clear();
    await this.server.stop();
  }

  private open(): AgentSession {
    const session = new InstanceSession(this.options);
    this.sessions.add(session);
    return {
      answer: (request) => session.answer(request),
      closed: () => {
        this.sessions.delete(session);
        session.closed();
      },
    };
  }
}
