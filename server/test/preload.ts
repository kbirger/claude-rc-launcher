// Loaded before every test file (`[test] preload` in bunfig.toml). A test with a bus subscriber that throws must not end
// the run with an unhandled error, as the hub and the node do not end in that case.
import { installRxErrorLog } from "../src/shared/rxErrors";

installRxErrorLog((line) => {
  console.error(line);
});
