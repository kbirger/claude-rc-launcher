import type { NodeEventSink } from "../../hosts";
import type { SudoBroker } from "./SudoBroker";

/** The options of the node routes for sudo (`sudoNodeApi`). The node wiring builds them. */
export interface SudoNodeOptions {
  events: NodeEventSink;
  broker: SudoBroker;
}
