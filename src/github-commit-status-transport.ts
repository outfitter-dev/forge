import { fullCommit } from "./buildkite-job.ts";
import { boundedBytes } from "./buildkite-receipt-read.ts";
import type {
  BuildkiteStatusTransport,
  BuildkiteStatusWrite,
} from "./buildkite-status-publication.ts";
import { commit, identifier, record } from "./github-response.ts";
import { parsePullRequest } from "./parse-github-pull-request.ts";

export interface GitHubCommitStatusOptions {
  repository: string;
  head: string;
  context: string;
  token: string;
  /** Stable numeric actor ID of the approved GitHub App's bot account. */
  producerId: number;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs: number;
  maxPages: number;
  maxResponseBytes: number;
}

/** Error messages contain no credentials, remote response or underlying error. */
export class GitHubCommitStatusError extends Error {
  constructor() {
    super("github-status-unavailable");
    this.name = "GitHubCommitStatusError";
  }
}

const positive = (value: number, maximum: number) =>
  Number.isSafeInteger(value) && value > 0 && value <= maximum;

/** Fixed-origin transport. GitHub rulesets separately pin the App integration. */
export const githubCommitStatusTransport = (
  options: GitHubCommitStatusOptions
): BuildkiteStatusTransport => {
  const {
    context,
    head,
    maxPages,
    maxResponseBytes,
    producerId,
    repository,
    timeoutMs,
    token,
    fetch: call,
  } = options;
  if (
    typeof repository !== "string" ||
    !/^[\w-]+\/[\w.-]+$/u.test(repository) ||
    [".", ".."].includes(repository.split("/")[1] ?? "") ||
    !fullCommit(head) ||
    typeof context !== "string" ||
    !/^[!-~]{1,100}$/u.test(context) ||
    typeof token !== "string" ||
    !/^[!-~]+$/u.test(token) ||
    !positive(producerId, Number.MAX_SAFE_INTEGER) ||
    !positive(timeoutMs, 60_000) ||
    !positive(maxPages, 100) ||
    !positive(maxResponseBytes, 1_048_576) ||
    typeof call !== "function"
  ) {
    throw new GitHubCommitStatusError();
  }
  const root = `/repos/${repository}`;
  const request = async (path: string, body?: BuildkiteStatusWrite) => {
    const controller = new AbortController();
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      controller.abort();
      deadline.reject(new GitHubCommitStatusError());
    }, timeoutMs);
    try {
      return await Promise.race([
        (async () => {
          const response = await call(`https://api.github.com${path}`, {
            body: body
              ? JSON.stringify({
                  context,
                  description: body.description,
                  state: body.state,
                  target_url: body.targetUrl,
                })
              : null,
            cache: "no-store",
            headers: {
              Accept: "application/vnd.github+json",
              Authorization: `Bearer ${token}`,
              "Cache-Control": "no-cache",
              "Content-Type": "application/json",
              "User-Agent": "forge",
              "X-GitHub-Api-Version": "2026-03-10",
            },
            method: body ? "POST" : "GET",
            redirect: "error",
            signal: controller.signal,
          });
          if (response.redirected || response.status !== (body ? 201 : 200)) {
            throw new GitHubCommitStatusError();
          }
          const bytes = await boundedBytes(response, maxResponseBytes);
          const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
          return { headers: response.headers, value };
        })(),
        deadline.promise,
      ]);
    } catch {
      throw new GitHubCommitStatusError();
    } finally {
      clearTimeout(timer);
    }
  };
  const list = async (path: string, query = "") => {
    const result: unknown[] = [];
    for (let page = 1; page <= maxPages; page += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Each page establishes whether another request is necessary.
      const response = await request(
        `${path}?${query}per_page=100&page=${page}`
      );
      if (!Array.isArray(response.value) || response.value.length > 100) {
        throw new GitHubCommitStatusError();
      }
      result.push(...response.value);
      const link = response.headers.get("link");
      if (
        !link ||
        (link.length <= 4096 && !/\brel\s*=\s*"?[^",;]*\bnext\b/iu.test(link))
      ) {
        return result;
      }
    }
    throw new GitHubCommitStatusError();
  };
  const status = (value: unknown): BuildkiteStatusWrite | null => {
    const source = record(value, "status");
    if (source.context !== context) {
      return null;
    }
    const creator = record(source.creator, "status.creator");
    if (identifier(creator.id, "status.creator.id") !== producerId) {
      return null;
    }
    if (
      creator.type !== "Bot" ||
      !["pending", "success", "failure"].includes(String(source.state)) ||
      typeof source.description !== "string" ||
      typeof source.target_url !== "string" ||
      source.description.includes(token) ||
      source.target_url.includes(token) ||
      // GitHub's status has a numeric ID, but its REST URL ends in the commit SHA.
      source.url !== `https://api.github.com${root}/statuses/${head}`
    ) {
      throw new GitHubCommitStatusError();
    }
    return {
      context,
      description: source.description,
      head,
      repository,
      state: source.state as BuildkiteStatusWrite["state"],
      targetUrl: source.target_url,
    };
  };
  return {
    latest: async () => {
      try {
        const statuses = await list(`${root}/commits/${head}/statuses`);
        for (const value of statuses) {
          const observed = status(value);
          if (observed) {
            return observed;
          }
        }
        return null;
      } catch {
        throw new GitHubCommitStatusError();
      }
    },
    pullRequests: async () => {
      try {
        const pulls = await list(`${root}/pulls`, "state=open&");
        const relevant = pulls.filter((value) => {
          const source = record(value, "pullRequest");
          identifier(source.number, "pullRequest.number");
          return (
            commit(
              record(source.head, "pullRequest.head").sha,
              "pullRequest.head.sha"
            ) === head
          );
        });
        return await Promise.all(
          relevant.map(async (value) => {
            const number = identifier(
              record(value, "pullRequest").number,
              "pullRequest.number"
            );
            const response = await request(`${root}/pulls/${number}`);
            return parsePullRequest(response.value);
          })
        );
      } catch {
        throw new GitHubCommitStatusError();
      }
    },
    write: async (value) => {
      if (
        value.repository !== repository ||
        value.head !== head ||
        value.context !== context ||
        !["pending", "success", "failure"].includes(value.state) ||
        !/^[ -~]{1,140}$/u.test(value.description) ||
        !/^https:\/\/[^\s]{1,2040}$/u.test(value.targetUrl) ||
        value.description.includes(token) ||
        value.targetUrl.includes(token)
      ) {
        throw new GitHubCommitStatusError();
      }
      try {
        const response = await request(`${root}/statuses/${head}`, value);
        const observed = status(response.value);
        if (
          !observed ||
          observed.state !== value.state ||
          observed.description !== value.description ||
          observed.targetUrl !== value.targetUrl
        ) {
          throw new GitHubCommitStatusError();
        }
      } catch {
        throw new GitHubCommitStatusError();
      }
    },
  };
};
