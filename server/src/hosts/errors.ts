export type HostFailure =
  "unreachable" | "timeout" | "certificate mismatch" | "rejected our credentials" | "bad response";

export class HostError extends Error {
  constructor(
    public host: string,
    public reason: HostFailure,
  ) {
    super(`host ${host}: ${reason}`);
    this.name = "HostError";
  }
}
