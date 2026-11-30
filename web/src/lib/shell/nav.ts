import type { ResolvedPathname } from "$app/types";
import { resolve } from "$app/paths";
import Home from "@tabler/icons-svelte/icons/home";
import Messages from "@tabler/icons-svelte/icons/messages";
import Server from "@tabler/icons-svelte/icons/server";
import ArrowUp from "@tabler/icons-svelte/icons/circle-arrow-up";
import Palette from "@tabler/icons-svelte/icons/palette";
import Key from "@tabler/icons-svelte/icons/key";

// The pages of the app, for the menu sheet (below 1024px) and the sidebar (from 1024px).
export type NavItem = { href: ResolvedPathname; label: string; icon: typeof Messages; also?: ResolvedPathname };

export const SSH_HREF = resolve("/ssh");

// The update history is part of Updates (the "All history" link there), so it is not an item. It lights up Updates.
function items(): NavItem[] {
  return [
    { href: resolve("/sessions"), label: "Sessions", icon: Messages },
    { href: resolve("/instances"), label: "Instances", icon: Home },
    { href: resolve("/nodes"), label: "Nodes", icon: Server },
    { href: resolve("/updates"), label: "Updates", icon: ArrowUp, also: resolve("/history") },
    { href: resolve("/appearance"), label: "Appearance", icon: Palette },
  ];
}

// Only an admin sets up and approves SSH access. The hub refuses everyone else anyway: this hides what would be refused.
export function navItems(isAdmin: boolean): NavItem[] {
  const all = items();
  return isAdmin ? [...all, { href: SSH_HREF, label: "SSH access", icon: Key }] : all;
}

export function isActive(item: NavItem, pathname: string): boolean {
  return pathname === item.href || pathname === item.also;
}
