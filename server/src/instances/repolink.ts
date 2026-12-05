import { HttpError } from "../shared/HttpError";
import { isValidDirName } from "./folders";

export interface RepoRef {
  owner: string;
  repo: string;
  url: string;
  dirName: string;
}

const PART = /^[A-Za-z0-9._-]+$/;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]*)$/;
const BAD = "enter a GitHub link or owner/repo";
const ONLY_GITHUB = "only github.com is supported (use an https://github.com link)";
const HTTPS_PREFIX = /^https?:\/\//i;

function isLinkForm(text: string): boolean {
  return HTTPS_PREFIX.test(text) || /^github\.com\//i.test(text);
}

function parseGithubUrl(text: string): URL {
  try {
    return new URL(HTTPS_PREFIX.test(text) ? text : `https://${text}`);
  } catch {
    throw new HttpError(400, BAD);
  }
}

/** The path segments of a github.com link. Refuses other hosts, ports and credentials. */
function segmentsOfLink(text: string): string[] {
  const parsedUrl = parseGithubUrl(text);

  if (parsedUrl.protocol !== "https:" || parsedUrl.hostname.toLowerCase() !== "github.com" || parsedUrl.port) {
    throw new HttpError(400, ONLY_GITHUB);
  }

  if (parsedUrl.username || parsedUrl.password) {
    throw new HttpError(400, "links with credentials are not allowed");
  }

  return parsedUrl.pathname.split("/").filter(Boolean);
}

/** The two segments of an `owner/repo` shorthand. Refuses SSH addresses and other hosts. */
function segmentsOfShorthand(text: string): string[] {
  if (text.includes(":")) {
    throw new HttpError(400, "SSH addresses are not supported; use an https://github.com link");
  }

  const segments = text.split("/");

  if (segments.length > 1 && /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(segments[0])) {
    throw new HttpError(400, ONLY_GITHUB);
  }

  if (segments.length !== 2) throw new HttpError(400, BAD);
  return segments;
}

function checkOwner(owner: string): void {
  if (!OWNER.test(owner)) {
    throw new HttpError(400, "invalid owner: use letters, digits and '-', starting with a letter or digit");
  }
}

function checkRepoName(repo: string): void {
  if (!PART.test(repo)) {
    throw new HttpError(400, "repo may only use letters, digits, '.', '_' and '-'");
  }

  if (repo.startsWith("-")) {
    throw new HttpError(400, `repo name "${repo}" cannot be used as a folder name because it starts with '-'`);
  }

  if (!isValidDirName(repo)) {
    throw new HttpError(400, `repo name "${repo}" is not a valid folder name`);
  }
}

export function parseRepoLink(input: string): RepoRef {
  const trimmed = typeof input === "string" ? input.trim() : "";
  const segments = isLinkForm(trimmed) ? segmentsOfLink(trimmed) : segmentsOfShorthand(trimmed);
  if (segments.length < 2) throw new HttpError(400, BAD);
  const owner = segments[0];
  const repo = segments[1].endsWith(".git") ? segments[1].slice(0, -4) : segments[1];
  checkOwner(owner);
  checkRepoName(repo);
  return { owner, repo, url: `https://github.com/${owner}/${repo}.git`, dirName: repo };
}
