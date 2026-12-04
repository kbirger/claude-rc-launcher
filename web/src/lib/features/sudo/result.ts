// The result of a sudo approval. The hub's callback sends the browser back to the SSH page with `?sudo=<code>`. The
// link holds only the code: this table holds the text, so that a made-up link cannot show any other text.

export type SudoResult = { ok: boolean; text: string };

const RESULTS: Record<string, SudoResult> = {
  approved: { ok: true, text: "Sudo request approved. The command runs now." },
  ended: { ok: false, text: "Not approved: the sudo request has ended or is unknown." },
  "sign-in": { ok: false, text: "Not approved: the sign-in failed." },
  gone: { ok: false, text: "Not approved: the session that asked is gone." },
  "no-ticket": { ok: false, text: "Not approved: the node did not take the approval." },
  off: { ok: false, text: "Not approved: sudo approval is not set up on the hub." },
  failed: { ok: false, text: "Not approved: the approval failed." },
};

/** The result for a code from the link, or `undefined` for no code or an unknown one. */
export function sudoResult(code: string | null | undefined): SudoResult | undefined {
  return code != null && Object.hasOwn(RESULTS, code) ? RESULTS[code] : undefined;
}
