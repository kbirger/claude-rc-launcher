import type { NodeEvents } from "../../hosts";
import type { SudoBroker } from "./SudoBroker";

/** The options of the node routes for sudo (`sudoNodeApi`). The node wiring builds them. */
export interface SudoNodeOptions {
  events: NodeEvents;
  broker: SudoBroker;
}
