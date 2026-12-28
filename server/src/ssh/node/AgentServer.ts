import { failureAnswer, parseRequest } from "../agentproto";
import type { AgentRequest } from "../agentproto";
import { FrameReader } from "../FrameReader";
import type { AgentTransport, ConnectionHandler, RawConnection, TransportListener } from "./agenttransport";

/** What an agent does for one client connection. */
export interface AgentSession {
  /** Gives the complete answer frame. A rejection becomes a failure answer, and the connection stays open. */
  answer(request: AgentRequest): Promise<Uint8Array>;
  /** The client is gone. A request can still be waiting in `answer`, and requests that came before can still follow. */
  closed(): void;
}

/** The state of one connection. */
interface Connection {
  reader: FrameReader;
  /** Requests of one connection are answered in the order they came. */
  tail: Promise<void>;
  raw: RawConnection;
  session: AgentSession;
}

/**
 * The frame loop of an SSH agent. It listens on a transport, cuts the bytes of each connection into requests and gives
 * them to the session of that connection, one after the other. A frame that is too big or a request that is cut short
 * closes that one connection, and the server keeps serving the others.
 */
export class AgentServer {
  private listener: TransportListener | undefined;

  /** `open` is called once for each new connection. */
  constructor(
    private readonly transport: AgentTransport,
    private readonly open: () => AgentSession,
  ) {}

  /** Listens and returns the path for the client: a socket file or a pipe name. */
  async start(): Promise<string> {
    if (this.listener) throw new Error("the agent is already started");
    this.listener = await this.transport.listen((raw) => this.attach(raw));
    return this.listener.path;
  }

  /** Closes every connection and removes the endpoint. */
  async stop(): Promise<void> {
    const listener = this.listener;
    this.listener = undefined;
    await listener?.stop().catch(() => {});
  }

  private attach(raw: RawConnection): ConnectionHandler {
    const session = this.open();
    const connection: Connection = { reader: new FrameReader(), tail: Promise.resolve(), raw, session };
    return {
      data: (chunk) => {
        AgentServer.onData(connection, chunk);
      },
      close: () => {
        session.closed();
      },
    };
  }

  private static onData(connection: Connection, chunk: Uint8Array): void {
    let payloads: Uint8Array[];

    try {
      payloads = connection.reader.push(chunk);
    } catch {
      connection.raw.end();
      return;
    }

    for (const payload of payloads) {
      connection.tail = connection.tail.then(() => AgentServer.answer(connection, payload));
    }
  }

  private static async answer({ raw, session }: Connection, payload: Uint8Array): Promise<void> {
    let request: AgentRequest;

    try {
      request = parseRequest(payload);
    } catch {
      // A request that is cut short or malformed: close this connection only.
      raw.end();
      return;
    }

    let reply: Uint8Array;

    try {
      reply = await session.answer(request);
    } catch {
      reply = failureAnswer();
    }

    raw.write(reply);
  }
}
