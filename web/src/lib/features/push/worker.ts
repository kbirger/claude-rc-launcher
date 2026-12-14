// Pure helpers for the push handlers of the service worker, so that tests can run them without a worker.

export type PushMessage = {
  title: string;
  body: string;
  url: string;
  tag: string;
  grantId?: string;
  sudoRequestId?: string;
  close?: boolean;
};

export type ClickData = { url: string; grantId?: string; sudoRequestId?: string };

/**
 * A link that stays on this site: one `/` and then a path. Anything else (another origin, `//host`, `/\host`, a
 * `javascript:` link, text that is not a link) becomes `/access`, so that a push can never open another site.
 */
export function safeUrl(url: unknown): string {
  if (typeof url !== "string" || !url.startsWith("/") || url[1] === "/" || url[1] === "\\") return "/access";
  const base = "https://site.invalid";

  try {
    return new URL(url, base).origin === base ? url : "/access";
  } catch {
    return "/access";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The JSON object in the text, or `undefined` when the text is not JSON or not an object. */
function parseObject(data: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(data);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The fields of a push that it may leave out. */
function optionalFields(item: Record<string, unknown>): Pick<PushMessage, "grantId" | "sudoRequestId" | "close"> {
  return {
    ...(typeof item.grantId === "string" ? { grantId: item.grantId } : {}),
    ...(typeof item.sudoRequestId === "string" ? { sudoRequestId: item.sudoRequestId } : {}),
    ...(item.close === true ? { close: true } : {}),
  };
}

/** The message of a push, or `undefined` when the text is not a JSON object with the needed fields. */
export function parsePush(data: string): PushMessage | undefined {
  const item = parseObject(data);
  if (!item) return undefined;
  const { title, body, tag } = item;
  if (typeof title !== "string" || typeof body !== "string" || typeof tag !== "string") return undefined;
  return { title, body, url: safeUrl(item.url), tag, ...optionalFields(item) };
}

/** The DOM types leave out actions, which only a service worker notification has. */
type WorkerNotificationOptions = NotificationOptions & { actions?: { action: string; title: string }[] };

export function notificationOptions(message: PushMessage): WorkerNotificationOptions {
  return {
    tag: message.tag,
    body: message.body,
    icon: "/icon-192.png",
    data: {
      url: safeUrl(message.url),
      ...(message.grantId ? { grantId: message.grantId } : {}),
      ...(message.sudoRequestId ? { sudoRequestId: message.sudoRequestId } : {}),
    } satisfies ClickData,
    ...(message.grantId || message.sudoRequestId
      ? {
          actions: [
            { action: "open", title: "Open" },
            { action: "deny", title: "Deny" },
          ],
        }
      : {}),
  };
}

/**
 * Deny needs a sudo request id or a grant id. A sudo request takes the sudo route. When the hub does not accept the
 * deny, or the call fails, the owner sees the page.
 */
export async function handleClick(
  action: string,
  data: ClickData,
  deps: {
    deny: (grantId: string) => Promise<Response>;
    denySudo: (sudoRequestId: string) => Promise<Response>;
    open: (url: string) => Promise<void>;
  },
): Promise<void> {
  if (action === "deny" && (data.sudoRequestId || data.grantId)) {
    try {
      const answer = data.sudoRequestId ? await deps.denySudo(data.sudoRequestId) : await deps.deny(data.grantId!);
      if (answer.ok) return;
    } catch {
      /* fall through: open the page */
    }
  }

  await deps.open(safeUrl(data.url));
}

/**
 * Which open window shows the page of a tapped notification: the index into `windowUrls`, and whether that window
 * must go to `url` first. A window on the same page wins, then any window of the app, so that a tap reuses the app
 * that is open instead of bringing it to the front on another page. `undefined` means: open a new window.
 */
export function pickWindow(
  windowUrls: string[],
  url: string,
  origin: string,
): { index: number; navigate: boolean } | undefined {
  const wanted = new URL(url, origin);
  const urls = windowUrls.map((item) => new URL(item, origin));
  const samePage = urls.findIndex((item) => item.pathname === wanted.pathname);
  const index = samePage === -1 ? (urls.length > 0 ? 0 : -1) : samePage;
  if (index === -1) return undefined;
  const current = urls.at(index);
  return { index, navigate: current?.pathname !== wanted.pathname || current.search !== wanted.search };
}

/** The part of the service worker registration that `showPush` needs. */
export type RegistrationLike = {
  showNotification: (title: string, options?: NotificationOptions) => Promise<void>;
  getNotifications: (filter?: { tag?: string }) => Promise<{ close: () => void }[]>;
};

/**
 * Shows a push. A `close` message shows a quiet notification with the same tag (Chrome requires a visible one for
 * each push) and then closes every notification of that tag, the new one and the earlier request.
 */
export async function showPush(message: PushMessage, registration: RegistrationLike): Promise<void> {
  if (!message.close) {
    await registration.showNotification(message.title, notificationOptions(message));
    return;
  }

  // The lookup can fail. Close what we can find before and after the quiet one, retry once, and never reject.
  const closeAll = async (): Promise<boolean> => {
    try {
      for (const item of await registration.getNotifications({ tag: message.tag })) item.close();
      return true;
    } catch {
      return false;
    }
  };

  await closeAll();

  try {
    await registration.showNotification(message.title, { tag: message.tag, silent: true, icon: "/icon-192.png" });
  } catch {
    return;
  }

  if (!(await closeAll())) await closeAll();
}

/** The parts of a `pushsubscriptionchange` event and of the worker that `renewSubscription` needs. */
export type RenewDeps = {
  oldKey: BufferSource | null | undefined;
  newSubscription: { toJSON: () => unknown } | null | undefined;
  /** The key of the hub, base64url, from `/api/push/key`. Used when the old subscription does not hold it. */
  hubKey: () => Promise<string>;
  subscribe: (options: PushSubscriptionOptionsInit) => Promise<{ toJSON: () => unknown }>;
  /** Posts the subscription to `/api/push/subscribe`. */
  register: (json: unknown) => Promise<Response>;
};

const keyFromText = (key: string) =>
  Uint8Array.from(atob(key.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));

/**
 * The browser replaced or dropped the subscription. The person chose notifications, so the worker makes a new one when
 * the browser did not, and registers it with the hub. Without this the hub keeps the dead one until the app opens.
 * Never rejects: when it fails, the app repairs the subscription at its next start.
 */
export async function renewSubscription(deps: RenewDeps): Promise<boolean> {
  try {
    const subscription =
      deps.newSubscription ??
      (await deps.subscribe({
        userVisibleOnly: true,
        applicationServerKey: deps.oldKey ?? keyFromText(await deps.hubKey()),
      }));
    return (await deps.register(subscription.toJSON())).ok;
  } catch {
    return false;
  }
}
