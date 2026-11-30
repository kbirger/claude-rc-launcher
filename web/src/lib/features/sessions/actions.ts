import { ApiError } from "../../shared/http";

/** The text of a failed start or stop. An older node has no such route: its catch-all answers 404 `not found`, and a body with no `error` also means no route. */
export function actionError(error: unknown, kind: "start" | "stop"): string {
  if (
    error instanceof ApiError &&
    error.status === 404 &&
    (error.body.error === undefined || error.body.error === "not found")
  )
    return kind === "start"
      ? "This node cannot start background sessions yet. Update the node first."
      : "This node cannot stop sessions yet. Update the node first.";
  return error instanceof Error ? error.message : "The request failed.";
}

/** The text of a stop that worked. `server`: a session of a Remote Control server, which starts again when someone opens it. */
export function stopSuccess(offer: "background" | "server"): string {
  return offer === "server"
    ? "The session is stopped. It starts again when someone opens it."
    : "The session is stopped.";
}

/** The color of a session Stop button: the same destructive red as Stop in the menu of an instance. */
export const STOP_RED = "text-destructive hover:text-destructive";

/** The dialog of "Stop and restart": the launcher stops the live process of a session before it starts the session in the background. */
export function restartAsk(busy: boolean): { title: string; body: string; label: string } {
  return {
    title: "Restart this session in the background?",
    body:
      "This session runs in another process now. The launcher must stop that process first, and then start the session again in the background with Remote Control. A reply in progress stops, and work that the process did not save is lost. The conversation itself is kept." +
      (busy ? " The session is busy now." : ""),
    label: "Stop and restart",
  };
}
