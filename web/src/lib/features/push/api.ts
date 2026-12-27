import { request } from "../../shared/http";

// The routes of the hub at `/api/push` (see `server/src/push/api/subscriptions.ts`). Any signed-in user can call them, except
// `/test`, which needs admin.

/** The public VAPID key, as base64url text. */
export const getKey = () => request<{ key: string }>("GET", "/api/push/key");
export const subscribe = (subscription: PushSubscriptionJSON) =>
  request<void>("POST", "/api/push/subscribe", subscription);
export const unsubscribe = (endpoint: string) => request<void>("POST", "/api/push/unsubscribe", { endpoint });
/** Sends a test notification to all devices of this user. `sent` counts the ones that the push services accepted. */
export const sendTest = () => request<TestResult>("POST", "/api/push/test");
export type TestResult = { sent: number; failed: number };
