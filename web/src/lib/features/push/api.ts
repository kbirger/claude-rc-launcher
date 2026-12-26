import { request } from "../../shared/http";

// The routes of the hub at `/api/push` (see `server/src/push/api/subscriptions.ts`). Any signed-in user can call them.

/** The public VAPID key, as base64url text. */
export const getKey = () => request<{ key: string }>("GET", "/api/push/key");
export const subscribe = (subscription: PushSubscriptionJSON) =>
  request<void>("POST", "/api/push/subscribe", subscription);
export const unsubscribe = (endpoint: string) => request<void>("POST", "/api/push/unsubscribe", { endpoint });
