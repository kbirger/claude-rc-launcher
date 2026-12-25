import { ApiError } from "./http";

/** A folder that Claude Code does not trust yet, for a user. The user is empty when nobody named one. */
export type TrustPrompt = { path: string; user: string };

const textOr = (value: unknown, fallback: string) => (typeof value === "string" ? value : fallback);

/** The folder and user of a 428 "untrusted" answer, or null for any other failure. The fallback fills what the server left out. */
export function untrustedPrompt(failure: unknown, fallback: TrustPrompt): TrustPrompt | null {
  if (!(failure instanceof ApiError) || failure.status !== 428 || failure.body?.code !== "untrusted") return null;
  return { path: textOr(failure.body.path, fallback.path), user: textOr(failure.body.user, fallback.user) };
}
