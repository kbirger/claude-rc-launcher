import type { BackgroundProcess, Instance, Instances } from "./types";

/** Finds the processes of the background sessions of each instance. */
export interface BackgroundLookup {
  find(list: Instance[]): Promise<Map<string, BackgroundProcess[]>>;
}

export const MEMORY_TIMEOUT_MS = 3000;
/** For this long, a read that fails or takes too long shows the last good numbers. */
const KEEP_MS = 30_000;

interface State {
  running?: Promise<Map<string, number> | undefined>;
  last?: { at: number; memory: Map<string, number> };
}
const states = new WeakMap<Instances, State>();

/** Starts a memory read, or joins the one that runs: a hung read must not pile up more. */
function readMemory(instances: Instances, background: BackgroundLookup, list: Instance[], state: State) {
  state.running ??= (async () => {
    try {
      const processes = await background.find(list).catch(() => new Map<string, BackgroundProcess[]>());
      const memory = await instances.memory(processes);
      state.last = { at: Date.now(), memory };
      return memory;
    } catch {
      return undefined;
    } finally {
      state.running = undefined;
    }
  })();
  return state.running;
}

/** The instance list with memory. A read that fails or takes too long gives the last numbers, or none. */
export async function listWithMemory(
  instances: Instances,
  background: BackgroundLookup,
  timeoutMs = MEMORY_TIMEOUT_MS,
): Promise<Instance[]> {
  const list = await instances.list();

  let cancel = () => {};

  const late = new Promise<undefined>((resolve) => {
    // Raw timer: a one-shot time limit of this call, cleared when the call ends. No poll, so no stop().
    const timer = setTimeout(resolve, timeoutMs);

    cancel = () => {
      clearTimeout(timer);
    };
  });

  try {
    const state = states.get(instances) ?? {};
    states.set(instances, state);
    const fresh = await Promise.race([readMemory(instances, background, list, state), late]);
    const kept = state.last && Date.now() - state.last.at < KEEP_MS ? state.last.memory : undefined;
    const memory = fresh ?? kept;
    return list.map((item) => {
      // A kept number is not for an instance that stopped running since.
      const bytes = item.state === "active" ? memory?.get(item.id) : undefined;
      return bytes === undefined ? item : { ...item, memory: bytes };
    });
  } finally {
    cancel();
  }
}
