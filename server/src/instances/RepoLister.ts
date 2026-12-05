import type { Identity } from "../shared/asuser";
import { HttpError } from "../shared/HttpError";
import type { Runner } from "../shared/runner";
import { firstLine } from "./commandtext";
import { DeadlineGh } from "./DeadlineGh";

export interface RepoGroup {
  owner: string;
  repos: { name: string; private: boolean; pushedAt: string }[];
}

const REPO_LIST_PARALLEL = 4;
const UNEXPECTED_OUTPUT = "unexpected output from gh";

async function mapLimit<Value, Result>(
  items: Value[],
  limit: number,
  fn: (value: Value) => Promise<Result>,
): Promise<Result[]> {
  const out = new Array<Result>(items.length);
  let next = 0;

  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const isOptionalText = (value: unknown): value is string | null | undefined =>
  value === null || value === undefined || typeof value === "string";

function parseRepo(raw: unknown): RepoGroup["repos"][number] {
  const repo = raw as { nameWithOwner?: unknown; isPrivate?: unknown; pushedAt?: unknown } | null;

  if (
    !repo ||
    typeof repo.nameWithOwner !== "string" ||
    typeof repo.isPrivate !== "boolean" ||
    !isOptionalText(repo.pushedAt)
  ) {
    throw new HttpError(502, UNEXPECTED_OUTPUT);
  }

  return { name: repo.nameWithOwner, private: repo.isPrivate, pushedAt: repo.pushedAt ?? "" };
}

const pushTime = (text: string) => {
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? -Infinity : parsed;
};

/** Newest push first. Repos with no valid time come last. Equal times sort by name. */
function byPushTime(repo: RepoGroup["repos"][number], right: RepoGroup["repos"][number]): number {
  const repoTime = pushTime(repo.pushedAt);
  const rightTime = pushTime(right.pushedAt);
  if (repoTime !== rightTime) return repoTime < rightTime ? 1 : -1;
  return repo.name < right.name ? -1 : repo.name > right.name ? 1 : 0;
}

function parseRepoList(stdout: string): RepoGroup["repos"] {
  let data: unknown;

  try {
    data = JSON.parse(stdout);
  } catch {
    throw new HttpError(502, UNEXPECTED_OUTPUT);
  }

  if (!Array.isArray(data)) throw new HttpError(502, UNEXPECTED_OUTPUT);
  return data.map(parseRepo).sort(byPushTime);
}

/** The repos that a user can clone: their own and the ones of their organizations, listed with `gh`. */
export class RepoLister {
  constructor(
    private readonly run: Runner,
    private readonly now: () => number,
  ) {}

  async list(identity: Identity): Promise<{ groups: RepoGroup[] }> {
    const gh = new DeadlineGh(this.run, this.now, identity);
    const login = (await gh.call(["api", "user", "--jq", ".login"])).trim();
    if (!login) throw new HttpError(502, UNEXPECTED_OUTPUT);
    const orgs = await this.orgNames(gh);
    const own = await this.reposOf(gh);
    const orgGroups = await mapLimit(orgs, REPO_LIST_PARALLEL, (org) => this.orgGroup(gh, org));
    // A skipped org is fine, but a list cut short by the deadline is not: fail instead of a partial answer.
    if (gh.expired) throw new HttpError(504, "gh timed out");
    const groups: RepoGroup[] = [{ owner: login, repos: own }];
    for (const orgGroup of orgGroups) if (orgGroup) groups.push(orgGroup);
    return { groups };
  }

  private async orgNames(gh: DeadlineGh): Promise<string[]> {
    const output = await gh.call(["api", "user/orgs", "--paginate", "--jq", ".[].login"]);
    return output
      .split("\n")
      .map((part) => part.trim())
      .filter(Boolean)
      .sort((left, right) => left.toLowerCase().localeCompare(right.toLowerCase()));
  }

  private reposOf(gh: DeadlineGh, owner?: string): Promise<RepoGroup["repos"]> {
    const args = ["repo", "list", "--limit", "200", "--json", "nameWithOwner,isPrivate,pushedAt"];
    return gh.call(owner ? [...args, "--", owner] : args).then(parseRepoList);
  }

  private async orgGroup(gh: DeadlineGh, org: string): Promise<RepoGroup | null> {
    try {
      const repos = await this.reposOf(gh, org);
      return repos.length ? { owner: org, repos } : null;
    } catch (caught) {
      console.error(
        `repo list for ${org} failed: ${caught instanceof HttpError ? caught.message : firstLine(String(caught))}`,
      );
      return null;
    }
  }
}
