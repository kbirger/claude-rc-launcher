/// <reference types="@sveltejs/kit" />
/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />
import { immutable } from "$app/manifest";
import { version } from "$app/env";
import {
  handleClick,
  parsePush,
  pickWindow,
  renewSubscription,
  showPush,
  type ClickData,
} from "#lib/features/push/worker";

declare const self: ServiceWorkerGlobalScope;

// Only the hashed build files are cached. Pages and API calls always go to the network, because the hub puts every
// page behind login and the data is live: a cached page could be a login redirect or stale session data.
const CACHE = `app-${version}`;
const BUILD = immutable.map((immutableItem) => `/${immutableItem.path}`);
const ASSETS = new Set(BUILD);

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((item) => item.addAll(BUILD))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !ASSETS.has(url.pathname)) return;
  event.respondWith(caches.match(request).then((hit) => hit ?? fetch(request)));
});

// Push: the hub sends one JSON message for each SSH request. Chrome requires a visible notification for every push,
// so a message that cannot be read still shows a generic one.
self.addEventListener("push", (event) => {
  const message = parsePush(event.data?.text() ?? "");
  const show = message
    ? showPush(message, self.registration)
    : self.registration.showNotification("SSH access requested", {
        tag: "ssh-request",
        body: "Open Access requests to answer.",
        icon: "/icon-192.png",
        data: { url: "/access" },
      });
  event.waitUntil(show);
});

/** The event that the DOM types of TypeScript leave out. Firefox fires it; Chrome may not, so the app also repairs at start. */
type PushSubscriptionChangeEvent = ExtendableEvent & {
  oldSubscription: PushSubscription | null;
  newSubscription: PushSubscription | null;
};

const postJson = (path: string, body: unknown) =>
  fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    redirect: "manual",
    body: JSON.stringify(body),
  });

self.addEventListener("pushsubscriptionchange", (event) => {
  const change = event as PushSubscriptionChangeEvent;
  change.waitUntil(
    renewSubscription({
      oldKey: change.oldSubscription?.options.applicationServerKey,
      newSubscription: change.newSubscription,
      hubKey: async () => {
        const answer = await fetch("/api/push/key", { credentials: "same-origin", redirect: "manual" });
        if (!answer.ok) throw new Error(`key ${answer.status}`);
        return ((await answer.json()) as { key: string }).key;
      },
      subscribe: (options) => self.registration.pushManager.subscribe(options),
      register: (json) => postJson("/api/push/subscribe", json),
    }),
  );
});

// A tap reuses the open app and sends it to the page of the notification, such as the approval of one request.
// `navigate` fails for a window that this worker does not control; a new window opens then.
async function focusOrOpen(url: string) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const choice = pickWindow(
    windows.map((item) => item.url),
    url,
    self.location.origin,
  );
  const client = choice === undefined ? undefined : windows.at(choice.index);

  if (!choice || !client) {
    await self.clients.openWindow(url);
    return;
  }

  const focused = await client.focus();
  if (!choice.navigate) return;

  try {
    const moved = await focused.navigate(url);
    if (!moved) await self.clients.openWindow(url);
  } catch {
    await self.clients.openWindow(url);
  }
}

const denyCall = (path: string) =>
  fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    redirect: "manual",
  });

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data as ClickData | undefined;
  event.waitUntil(
    handleClick(
      event.action,
      { url: data?.url ?? "/access", grantId: data?.grantId, sudoRequestId: data?.sudoRequestId },
      {
        // Same call as `denyGrant` in the page: JSON content type, and the cookie goes along on a same-origin fetch.
        // A forward-auth redirect is an opaque redirect (not ok), so the page opens instead of a false success.
        deny: (grantId) => denyCall(`/api/ssh/grants/${encodeURIComponent(grantId)}/deny`),
        denySudo: (sudoRequestId) => denyCall(`/api/sudo/requests/${encodeURIComponent(sudoRequestId)}/deny`),
        open: focusOrOpen,
      },
    ),
  );
});
