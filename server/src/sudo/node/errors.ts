/** The work on the sudo node files stopped, and nothing is half done that a rerun cannot repair. The message tells why. */
export class ElevateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ElevateError";
  }
}
