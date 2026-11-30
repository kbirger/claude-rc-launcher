import type { TrustStore } from "../../../src/instances/types";

export const allTrusted: TrustStore = {
  checker: () => Promise.resolve(() => true),
  add: async () => {},
};
