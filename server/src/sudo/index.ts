// What other features may import from sudo approval. A feature imports sudo/ only through this file. The platform
// folders do too: they build the sudo wiring of a node from these parts.
export { SudoBroker } from "./node/SudoBroker";
export type { SudoRequestInput } from "./node/SudoBroker";
export type { SudoNodeOptions } from "./node/types";
