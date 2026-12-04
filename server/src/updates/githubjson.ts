import { RELEASE_REPO } from "./release";

/** The URL of a part of the release API of GitHub, for example `releases/latest`. */
export const releaseApiUrl = (path: string): string => `https://api.github.com/repos/${RELEASE_REPO}/${path}`;

/**
 * Reads the JSON that GitHub answers at `url`. A failure becomes the error that `fail` makes from a message: the network
 * failed, GitHub answered with an error status, or the body is not JSON.
 */
export async function fetchGithubJson(
  fetchFn: typeof fetch,
  url: string,
  fail: (message: string) => Error,
): Promise<unknown> {
  let res: Response;

  try {
    res = await fetchFn(url, {
      headers: { accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw fail(`could not reach GitHub: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!res.ok) throw fail(`GitHub answered ${res.status}`);

  try {
    return await res.json();
  } catch {
    throw fail("GitHub sent an unreadable answer");
  }
}
