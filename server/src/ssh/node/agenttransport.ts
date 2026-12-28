// The seam between an SSH agent of the node and the endpoint that it listens on: a Unix socket (UnixAgentTransport.ts) or
// a named pipe on Windows. The agent code is the same for both.

/** One client connection, as the agent sees it. A write never fails: the transport queues what the peer did not take. */
export interface RawConnection {
  write(bytes: Uint8Array): void;
  end(): void;
}

/** What the transport calls for one connection. */
export interface ConnectionHandler {
  data(chunk: Uint8Array): void;
  /** The peer or the transport closed the connection. The transport calls it once. Optional. */
  close?(): void;
}

export interface TransportListener {
  /** The path that goes to the session: a socket file or a pipe name. */
  path: string;
  /** Closes every connection and removes the endpoint. */
  stop(): Promise<void>;
}

/** Listens for the agent. `accept` is called once for each new connection. */
export interface AgentTransport {
  listen(accept: (connection: RawConnection) => ConnectionHandler): Promise<TransportListener>;
}
