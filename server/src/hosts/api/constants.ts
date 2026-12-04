/** A node's update downloads two release assets and checks them before it answers. */
export const UPDATE_TIMEOUT_MS = 180_000;
/** The node call to start a background session takes up to about 120 s. */
export const BACKGROUND_TIMEOUT_MS = 150_000;
/** The node call to stop a session waits up to about 15 s for the process to end, and the checked kill takes more. */
export const STOP_TIMEOUT_MS = 60_000;
/** `gh repo list` over many organizations can be slow. */
export const REPOS_TIMEOUT_MS = 120_000;
/** The node waits up to 15 seconds for the device code. */
export const LOGIN_START_TIMEOUT_MS = 20_000;
