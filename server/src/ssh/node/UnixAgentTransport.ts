import type { AgentTransport, ConnectionHandler, RawConnection, TransportListener } from "./agenttransport";
import { BunConnection } from "./BunConnection";
import { listenStaged, removeQuietly } from "./files";
import type { Chown } from "./files";

export interface UnixAgentTransportOptions {
  /** The path of the socket file, in the folder of the instance, which its user owns. */
  path: string;
  /** The top folder of the node. The socket is made in its staging folder and then moved to `path` (files.ts). */
  topDir: string;
  /** When given, the socket file belongs to this user and group. */
  owner?: { uid: number; gid: number };
  /** Changes the owner of the staged socket. For tests. */
  chown?: Chown;
}

interface UnixConnection {
  handler: ConnectionHandler;
  bun: BunConnection;
}

/** The agent transport for a Unix socket with mode 600. A failed start leaves no listener and no file. */
export class UnixAgentTransport implements AgentTransport {
  constructor(private readonly options: UnixAgentTransportOptions) {}

  async listen(accept: (connection: RawConnection) => ConnectionHandler): Promise<TransportListener> {
    const { path, topDir, owner, chown } = this.options;
    const listener = await listenStaged({
      dir: topDir,
      path,
      ...(owner ? { owner } : {}),
      ...(chown ? { chown } : {}),
      listen: (staged) =>
        Bun.listen<UnixConnection>({
          unix: staged,
          socket: {
            open: (socket) => {
              const bun = new BunConnection(socket);
              socket.data = { handler: accept(bun), bun };
            },
            data: (socket, chunk) => {
              socket.data.handler.data(new Uint8Array(chunk));
            },
            drain: (socket) => {
              socket.data.bun.flush();
            },
            close: (socket) => {
              socket.data.handler.close?.();
            },
            error: () => {},
          },
        }),
    });

    return {
      path,
      stop: async () => {
        listener.stop(true);
        // The removal never follows a link.
        await removeQuietly(path);
      },
    };
  }
}
