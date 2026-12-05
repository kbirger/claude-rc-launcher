import type { Tbl } from "./Tbl";

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]", "::1"];

/** True for an http URL that is accepted: its host is loopback, or insecure URLs are allowed. */
const plainHttpAccepted = (url: URL, allowInsecure: boolean | undefined): boolean =>
  url.protocol === "http:" && (LOOPBACK.includes(url.hostname) || allowInsecure === true);

/** https, or http only for loopback (or when `allowInsecure`). Pushes a problem and returns false otherwise. */
export function checkUrl(
  tbl: Tbl,
  key: string,
  value: string,
  options: { allowInsecure?: boolean; hint?: string } = {},
): boolean {
  let parsedUrl: URL;

  try {
    parsedUrl = new URL(value);
  } catch {
    tbl.problems.push(`${tbl.path(key)} is not a valid URL: ${value}`);
    return false;
  }

  if (parsedUrl.protocol === "https:") return true;
  if (plainHttpAccepted(parsedUrl, options.allowInsecure)) return true;
  tbl.problems.push(
    `${tbl.path(key)} must be https (http is only accepted for localhost/127.0.0.1/::1${options.hint ?? ""})`,
  );
  return false;
}
