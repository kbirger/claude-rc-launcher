import { request } from "../../shared/http";

import type { Role } from "./can";

/** `noLogin`: the hub runs without login (`user_auth.mode = "trusted-network"`), so there is nothing to log out of. */
export type Me = {
  sub: string;
  name: string;
  email?: string;
  username?: string;
  role?: Role;
  logoutUrl?: string;
  noLogin?: boolean;
};

/** The address that logs the user out, or `undefined` when the hub has no login. */
export const logoutUrlOf = (me: Me | undefined): string | undefined =>
  me?.noLogin ? undefined : (me?.logoutUrl ?? "/auth/logout");

export const getMe = () => request<Me>("GET", "/api/me");
