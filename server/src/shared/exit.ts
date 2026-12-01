/**
 * Ends the process with an exit code. The entry points (`index.ts` and `index.win.ts`) use it and nothing else does:
 * code that is not an entry point returns or throws, so that a test can call it. It has the return type `never`, so that
 * the code after a call is known to be unreachable (a variable that is set before the call stays definitely set).
 */
export function exitWith(code: number): never {
  // eslint-disable-next-line n/no-process-exit -- this is the one place that ends the process with an exit code
  process.exit(code);
}
