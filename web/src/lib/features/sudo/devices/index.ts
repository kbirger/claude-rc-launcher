// The public face of the sudo devices: the page, and the block of pending changes for Access requests.
export { default as SudoDevicesPage } from "./SudoDevicesPage.svelte";
export { default as PendingChanges } from "./PendingChanges.svelte";
// The This phone page of the app shell finds the pending add of the phone with these.
export { authentikApproves, missingOf, pendingAddOf, pendingChangeIds } from "./devices.svelte";
export { catchUpMutation, DEVICES_KEY, devicesQuery } from "./queries";
export type { DeviceChange } from "./api";
