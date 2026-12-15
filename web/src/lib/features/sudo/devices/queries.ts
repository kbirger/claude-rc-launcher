import type { QueryClient } from "@tanstack/svelte-query";
import { SUDO_KEY } from "../queries";
import { addDevice, denyChange, listDevices, removeDevice, type DeviceKey } from "./api";

export const DEVICES_KEY = ["sudo", "devices"] as const;
/** How often a page reads the devices while a change waits for approval or delivery. */
export const DEVICES_POLL_MS = 5000;

export const devicesQuery = () => ({
  queryKey: DEVICES_KEY,
  queryFn: listDevices,
  staleTime: 2000,
  refetchOnWindowFocus: true,
  retry: false as const,
});

// A change shows in the list of devices and, with authentik, in the requests that carry its link.
const refresh = (client: QueryClient) => () =>
  Promise.all([client.invalidateQueries({ queryKey: DEVICES_KEY }), client.invalidateQueries({ queryKey: SUDO_KEY })]);

export const addDeviceMutation = (client: QueryClient) => ({
  mutationKey: [...DEVICES_KEY, "add"] as const,
  mutationFn: (body: { name: string; key: DeviceKey }) => addDevice(body),
  onSettled: refresh(client),
});

export const removeDeviceMutation = (client: QueryClient) => ({
  mutationKey: [...DEVICES_KEY, "remove"] as const,
  mutationFn: (kid: string) => removeDevice(kid),
  onSettled: refresh(client),
});

export const denyChangeMutation = (client: QueryClient) => ({
  mutationKey: [...DEVICES_KEY, "deny"] as const,
  mutationFn: (id: string) => denyChange(id),
  onSettled: refresh(client),
});
