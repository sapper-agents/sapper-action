import { existsSync, readFileSync } from "node:fs";
import { MARKER } from "./render";

type Fetch = typeof fetch;

class GitHubError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export type GitHub = {
  api: string;
  repository: string;
  token: string;
  sha: string;
  pullRequest: number | null;
  // The pull request's author, which stays the same when someone else re-runs or pushes to it.
  author: string;
  fromFork: boolean;
  runUrl: string;
  ref: string;
};

export function fromEnv(env: NodeJS.ProcessEnv, token: string): GitHub {
  const event = env.GITHUB_EVENT_PATH && existsSync(env.GITHUB_EVENT_PATH) ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) : {};
  const pr = event.pull_request;
  return {
    api: env.GITHUB_API_URL ?? "https://api.github.com",
    repository: env.GITHUB_REPOSITORY ?? "",
    token,
    // On pull_request events GITHUB_SHA is the merge commit; checks belong on the head commit.
    sha: pr?.head?.sha ?? env.GITHUB_SHA ?? "",
    pullRequest: typeof pr?.number === "number" ? pr.number : null,
    author: typeof pr?.user?.login === "string" ? pr.user.login : "",
    // A deleted fork leaves head.repo null.
    fromFork: Boolean(pr && (pr.head?.repo === null || (pr.head?.repo?.full_name && pr.head.repo.full_name !== pr.base?.repo?.full_name))),
    runUrl: env.GITHUB_SERVER_URL && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : "",
    ref: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || "",
  };
}

// A missing permission (a pull request from a fork, or no `checks: write`) costs the comment or the
// check, never the job: the job's own exit code still carries the result.
export class Publisher {
  warnings: string[] = [];
  constructor(readonly gh: GitHub, readonly fetcher: Fetch = fetch) {}

  private async call(method: string, path: string, body?: unknown) {
    const res = await this.fetcher(`${this.gh.api}${path}`, {
      method,
      signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${this.gh.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json", "user-agent": "sapper-action" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new GitHubError(`${method} ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`, res.status);
    return res.status === 204 ? null : res.json();
  }

  private async attempt<T>(what: string, run: () => Promise<T>): Promise<T | null> {
    if (!this.gh.token || !this.gh.repository) return null;
    try {
      return await run();
    } catch (err) {
      this.warnings.push(`Could not ${what}: ${(err as Error).message}`);
      return null;
    }
  }

  startCheck(name: string) {
    return this.attempt("create the check run (the workflow needs `checks: write`)", async () => {
      const run = (await this.call("POST", `/repos/${this.gh.repository}/check-runs`, { name, head_sha: this.gh.sha, status: "in_progress", started_at: new Date().toISOString() })) as { id: number };
      return run.id;
    });
  }

  finishCheck(id: number | null, conclusion: string, title: string, summary: string, detailsUrl?: string) {
    if (id === null) return Promise.resolve(null);
    return this.attempt("complete the check run", () =>
      this.call("PATCH", `/repos/${this.gh.repository}/check-runs/${id}`, { status: "completed", conclusion, completed_at: new Date().toISOString(), output: { title, summary }, ...(detailsUrl ? { details_url: detailsUrl } : {}) }),
    );
  }

  // One comment per pull request, found by its marker and edited in place on every run. Only a comment the
  // workflow's own token posted (github-actions[bot]) is edited, so a person quoting the marker never has their
  // comment overwritten. Another token that may not edit that comment posts a new one instead.
  upsertComment(body: string) {
    const pr = this.gh.pullRequest;
    if (pr === null) return Promise.resolve(null);
    return this.attempt("write the pull request comment (the workflow needs `pull-requests: write`)", async () => {
      const mine = await this.botComment(pr);
      if (mine !== null) {
        try {
          return await this.call("PATCH", `/repos/${this.gh.repository}/issues/comments/${mine}`, { body });
        } catch (err) {
          if (!(err instanceof GitHubError && (err.status === 403 || err.status === 404))) throw err;
        }
      }
      return this.call("POST", `/repos/${this.gh.repository}/issues/${pr}/comments`, { body });
    });
  }

  private async botComment(pr: number) {
    for (let page = 1; page <= 20; page++) {
      const comments = (await this.call("GET", `/repos/${this.gh.repository}/issues/${pr}/comments?per_page=100&page=${page}`)) as { id: number; body?: string; user?: { login?: string; type?: string } }[];
      const mine = comments.find((c) => c.body?.startsWith(MARKER) && c.user?.login === "github-actions[bot]" && c.user.type === "Bot");
      if (mine) return mine.id;
      if (comments.length < 100) break;
    }
    return null;
  }
}
