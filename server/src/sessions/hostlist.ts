/**
 * The part of the host registry that the hub copy of the session lists and the beat read. `HostRegistry` (hosts) has
 * this shape. The sessions feature names only the part of the registry that it uses. It takes the changes of the
 * registry from the hub bus (`hosts.changed`).
 */
export interface HostList {
  list(): { host: { id: string; name: string } }[];
  get(id: string):
    | {
        host: { name: string };
        client: {
          call(method: "POST", path: string, options?: { json?: unknown; timeoutMs?: number }): Promise<unknown>;
        };
      }
    | undefined;
}
