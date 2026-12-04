import type { Instance, Instances } from "./types";

/** The process ids of the background sessions of each instance. */
export type BackgroundLookup = (list: Instance[]) => Promise<Map<string, number[]>>;

export const MEMORY_TIMEOUT_MS = 3000;

/** The instance list with memory. A read that fails or takes too long gives the list without it. */
export async function listWithMemory(
  instances: Instances,
  background: BackgroundLookup,
  timeoutMs = MEMORY_TIMEOUT_MS,
): Promise<Instance[]> {
  const list = await instances.list();

  let cancel = () => {};

  const late = new Promise<undefined>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);

    cancel = () => {
      clearTimeout(timer);
    };
  });
  const read = async () => instances.memory(await background(list).catch(() => new Map<string, number[]>()));

  try {
    const memory = await Promise.race([read(), late]).catch(() => undefined);
    return list.map((item) => {
      const bytes = memory?.get(item.id);
      return bytes === undefined ? item : { ...item, memory: bytes };
    });
  } finally {
    cancel();
  }
}
