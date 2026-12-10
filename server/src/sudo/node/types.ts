import type { NodeEventSink } from "../../hosts";
import type { SudoBroker } from "./SudoBroker";

/**
 * Whether the part of the node that runs an approved command can work now. A Windows node needs its elevate service.
 * `refusal` gives a plain reason, or undefined when sudo requests can work.
 */
export interface ElevateServiceStatus {
  refusal(): Promise<string | undefined>;
}

/** The options of the node routes for sudo (`sudoNodeApi`). The node wiring builds them. */
export interface SudoNodeOptions {
  events: NodeEventSink;
  broker: SudoBroker;
}
