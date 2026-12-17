// The public face of the sudo feature: the card with the requests that wait for the owner.
export { default as SudoRequestList } from "./SudoRequestList.svelte";
// The menu badge counts the requests with this query.
export { SUDO_BADGE_POLL_MS, sudoRequestsQuery } from "./queries";
export { sudoOpenPath, sudoResult, type SudoResult } from "./result";
