import type { StreamListeners } from "#contracts/stream";

/**
 * The string listeners of keepStream for typed listeners: each one parses the data and calls the listener of its event.
 * Data that does not parse, or a listener that throws, is skipped. The next event brings the state.
 */
export function parsedListeners<Events>(listeners: StreamListeners<Events>): Record<string, (data: string) => void> {
  const parsed: Record<string, (data: string) => void> = {};

  for (const name of Object.keys(listeners) as (keyof Events & string)[]) {
    parsed[name] = (data) => {
      try {
        listeners[name](JSON.parse(data) as Events[typeof name]);
      } catch {
        // Skipped.
      }
    };
  }

  return parsed;
}
