import { HttpError } from "../shared/HttpError";
import type { Instances } from "./types";

/** What a hub without sessions answers to a request that needs an instance or a folder of its own. */
export const NO_SESSIONS_HERE = "this hub runs no sessions of its own: choose a node";

const refuse = (): Promise<never> => Promise.reject(new HttpError(404, NO_SESSIONS_HERE));

/** The instance backend of a hub that runs no sessions: it has no instance, and it starts none. */
export const noInstances: Instances = {
  list: () => Promise.resolve([]),
  memory: () => Promise.resolve(new Map()),
  start: refuse,
  stop: refuse,
  logs: refuse,
  users: refuse,
  trustFilter: refuse,
  dirOwnerFor: () => Promise.resolve(undefined),
};
