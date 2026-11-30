// What index.win.ts may import from the Windows platform folder. Only index.win.ts imports this file, so the Linux
// binaries do not contain the code of platform/windows/.
export { checkServiceAccount } from "./account";
export { windowsClientLookup } from "./clients";
export { windowsDataDir, WINDOWS_CONFIG_DEFAULTS } from "./config";
export { definitionStatus } from "./definition";
export { createWindowsSsh } from "./ssh";
export { planSessions, serviceAdminState } from "./token";
export { confirmPendingUpdate, createWindowsUpdater, realWinUpdateEnv, UPDATE_EXIT_CODE } from "./update";
export { WinBackground } from "./WinBackground";
export { taskkillTree, WinInstances } from "./WinInstances";
export { WinSshBridge } from "./WinSshBridge";
