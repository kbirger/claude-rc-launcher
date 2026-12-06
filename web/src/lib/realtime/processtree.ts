import type { TreeKey, TreeUpdate } from "../features/sessions/api";
import { keepStream } from "./stream";

type StreamOptions = Omit<Parameters<typeof keepStream>[0], "url" | "name" | "listeners" | "onOpen">;

/**
 * The process tree of one session (`GET /api/process-trees/events`). Each `tree` event is the whole state. The returned
 * function closes the stream.
 */
export function connectProcessTree(
  key: TreeKey,
  onUpdate: (update: TreeUpdate) => void,
  options: StreamOptions = {},
): () => void {
  const params = new URLSearchParams({ host: key.host, instance: key.instance, session: key.session });

  return keepStream({
    ...options,
    url: `/api/process-trees/events?${params}`,
    name: "process tree stream",
    listeners: {
      tree(data) {
        try {
          const update = JSON.parse(data) as TreeUpdate;
          if (typeof update?.status === "string") onUpdate(update);
        } catch {
          // An event that does not parse is skipped. The next event brings the state.
        }
      },
    },
  });
}
