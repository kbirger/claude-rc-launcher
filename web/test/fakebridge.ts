import { BRIDGE_NAME, type BridgePort } from "../src/lib/shared/appshell";

type Answer = { ok: true; value?: unknown } | { ok: false; error: string } | "silent";

/**
 * A stand-in for the object that the Android app puts on the page. `answers` maps a message type to its answer, or to
 * a function of the message. `sent` records the messages. `install()` puts it on `globalThis` and returns the remover.
 */
export function fakeBridge(answers: Record<string, Answer | ((message: Record<string, unknown>) => Answer)> = {}) {
  const sent: Record<string, unknown>[] = [];
  const listeners: ((event: { data: unknown }) => void)[] = [];

  const port: BridgePort = {
    postMessage(message) {
      const parsed = JSON.parse(message) as Record<string, unknown>;
      sent.push(parsed);
      const entry = answers[String(parsed.type)];
      const answer = typeof entry === "function" ? entry(parsed) : (entry ?? { ok: true });
      if (answer === "silent") return;
      const data = JSON.stringify({ id: parsed.id, ...answer });
      queueMicrotask(() => listeners.forEach((listener) => listener({ data })));
    },
    addEventListener(_type, listener) {
      listeners.push(listener);
    },
  };

  const install = () => {
    Reflect.set(globalThis, BRIDGE_NAME, port);
    return () => Reflect.deleteProperty(globalThis, BRIDGE_NAME);
  };

  return { port, sent, install };
}
