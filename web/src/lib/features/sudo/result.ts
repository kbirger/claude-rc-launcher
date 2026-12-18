// The result of a sudo approval. The hub's callback sends the browser back to Access requests with `?sudo=<code>`. The
// link holds only the code: this table holds the text, so that a made-up link cannot show any other text.

export type SudoResult = { ok: boolean; text: string };

const RESULTS: Record<string, SudoResult> = {
  approved: { ok: true, text: "Request approved: The command will now run." },
  ended: { ok: false, text: "Request not approved: The request has expired or was already answered." },
  "sign-in": { ok: false, text: "Request not approved: The sign-in failed." },
  // The node answers this when the `claude-rc sudo` command that asked no longer waits. Authentik is not involved.
  gone: { ok: false, text: "Request not approved: The requesting session has ended or is missing." },
  "no-ticket": { ok: false, text: "Request not approved: The node did not accept the approval." },
  off: { ok: false, text: "Request not approved: Sudo approval is not set up on the hub." },
  failed: { ok: false, text: "Request not approved: The approval failed." },
};

/** The result for a code from the link, or `undefined` for no code or an unknown one. */
export function sudoResult(code: string | null | undefined): SudoResult | undefined {
  return typeof code === "string" && Object.hasOwn(RESULTS, code) ? RESULTS[code] : undefined;
}

/** The hub page that sends a browser to authentik's approval of a sudo request or a device change. */
export const sudoOpenPath = (id: string) => `/sudo/open/${encodeURIComponent(id)}`;
