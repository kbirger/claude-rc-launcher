import type { UpdateEntry } from "./UpdateRecord";

type Level = "log" | "warn" | "error";

const MAX_TEXT = 200;

/** Cuts untrusted text for the journal: control characters become spaces and the length is capped. */
export function journalText(text: string): string {
  const flat = text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
  return flat.length > MAX_TEXT ? flat.slice(0, MAX_TEXT - 3) + "..." : flat;
}

/**
 * Returns a listener for `UpdateRecord.onChange` that writes the story of each update: the start, each new step
 * and the result. A repeat of a step or of a result writes nothing.
 */
export function updateJournal(log: (line: string, level: Level) => void): (updateEntry: UpdateEntry) => void {
  const seen = new Map<string, string>(); // host -> key of the last state that was logged

  return (updateEntry) => {
    const prev = seen.get(updateEntry.host);
    const key =
      updateEntry.status === "running"
        ? journalRunning(log, updateEntry, prev)
        : journalSettled(log, updateEntry, prev);
    seen.set(updateEntry.host, key);
  };
}

type Log = (line: string, level: Level) => void;

/** The step with its detail, as the journal shows it. */
const stepText = (step: string, detail: string | undefined): string =>
  `${step}${detail ? `: ${journalText(detail)}` : ""}`;

/** Logs the start of a run, and each new step of it. Returns the key of the state that it logged. */
function journalRunning(log: Log, updateEntry: UpdateEntry, prev: string | undefined): string {
  const run = `${updateEntry.startedAt}\u0000`;
  if (!prev?.startsWith(run))
    log(
      `[update] ${updateEntry.host} started by ${journalText(updateEntry.startedBy)} from ${journalText(updateEntry.from)}`,
      "log",
    );
  const key = `${run}${updateEntry.step ?? ""}\u0000${updateEntry.stepDetail ?? ""}`;
  if (updateEntry.step !== undefined && prev !== key)
    log(`[update] ${updateEntry.host} step ${stepText(updateEntry.step, updateEntry.stepDetail)}`, "log");
  return key;
}

/** The level of the line for a result: a failure is an error, a rollback is a warning. */
function resultLevel(status: UpdateEntry["status"]): Level {
  if (status === "failed" || status === "unknown") return "error";
  return status === "rolled back" ? "warn" : "log";
}

/** Logs the result of a run once. Returns the key of the state. */
function journalSettled(log: Log, updateEntry: UpdateEntry, prev: string | undefined): string {
  const key = `${updateEntry.startedAt}\u0000final\u0000${updateEntry.status}`;
  if (prev === key) return key;
  const to = updateEntry.to ? ` (${journalText(updateEntry.to)})` : "";
  const err = updateEntry.error ? `: ${journalText(updateEntry.error)}` : "";
  log(`[update] ${updateEntry.host} ${updateEntry.status}${to}${err}`, resultLevel(updateEntry.status));
  return key;
}
