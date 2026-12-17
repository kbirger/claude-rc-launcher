import type { ResolvedPathname } from "$app/types";
import { resolve } from "$app/paths";
import Home from "~icons/tabler/home";
import Messages from "~icons/tabler/messages";
import Server from "~icons/tabler/server";
import ArrowUp from "~icons/tabler/circle-arrow-up";
import Palette from "~icons/tabler/palette";
import Key from "~icons/tabler/key";
import DeviceMobile from "~icons/tabler/device-mobile";
import Settings from "~icons/tabler/settings";
import Bell from "~icons/tabler/bell";
import Inbox from "~icons/tabler/inbox";

// The pages of the app, for the menu sheet (below 1024px) and the sidebar (from 1024px).
export type NavLink = { href: ResolvedPathname; label: string; icon: typeof Messages; also?: ResolvedPathname };
export type NavGroup = { label: string; icon: typeof Messages; children: NavLink[] };
export type NavEntry = NavLink | NavGroup;

export const ACCESS_HREF = resolve("/access");
export const APPEARANCE_HREF = resolve("/settings/appearance");

// The update history is part of Updates (the "All history" link there), so it is not an item. It lights up Updates.
// Only an admin approves requests, gets notifications and sets up SSH access. The hub refuses everyone else anyway: this hides what would be
// refused.
// Inside the app shell, the Phone app page is about the phone itself.
export function navItems(isAdmin: boolean, inApp = false): NavEntry[] {
  const settings: NavLink[] = [{ href: APPEARANCE_HREF, label: "Appearance", icon: Palette }];

  if (isAdmin) {
    settings.push(
      { href: resolve("/settings/notifications"), label: "Notifications", icon: Bell },
      { href: resolve("/settings/ssh"), label: "SSH access", icon: Key },
      { href: resolve("/settings/sudo-devices"), label: "Sudo devices", icon: DeviceMobile },
      { href: resolve("/settings/phone-app"), label: inApp ? "This phone" : "Phone app", icon: DeviceMobile },
    );
  }

  const access: NavLink[] = isAdmin ? [{ href: ACCESS_HREF, label: "Access requests", icon: Inbox }] : [];

  return [
    { href: resolve("/sessions"), label: "Sessions", icon: Messages },
    { href: resolve("/instances"), label: "Instances", icon: Home },
    { href: resolve("/nodes"), label: "Nodes", icon: Server },
    { href: resolve("/updates"), label: "Updates", icon: ArrowUp, also: resolve("/history") },
    ...access,
    { label: "Settings", icon: Settings, children: settings },
  ];
}

export function isActive(item: NavLink, pathname: string): boolean {
  return pathname === item.href || pathname === item.also;
}
