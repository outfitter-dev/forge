import type { AdmissionObservation } from "./admission-rehearsal-types.ts";
import { digest } from "./check-config.ts";
import { GitHubReadError } from "./github-pull-request-reads.ts";
import { isRecord } from "./github-response.ts";
import { parsePullRequest } from "./parse-github-pull-request.ts";

const ROOT = "https://api.github.com/repos/outfitter-dev/forge";
type Reader = (url: string, init: RequestInit) => Promise<Response>;
const pick = (value: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(
    keys.filter((key) => key in value).map((key) => [key, value[key]])
  );

/** No token input, environment lookup, arbitrary URL, POST or mutation adapter. */
export const publicAdmissionObservation = async (
  pullRequest: number,
  fetcher: Reader = globalThis.fetch
): Promise<AdmissionObservation> => {
  if (!Number.isSafeInteger(pullRequest) || pullRequest < 1) {
    throw new Error("subject-invalid");
  }
  const receipts: { path: string; servedAt: string; digest: string }[] = [];
  const read = async (path: string): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetcher(`${ROOT}${path}`, {
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "forge-read-only-rehearsal",
          "x-github-api-version": "2022-11-28",
        },
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new GitHubReadError("request-failed");
    }
    if (!response.ok) {
      throw new Error(`public-read-failed-${response.status}`);
    }
    if (response.headers.get("link")?.includes('rel="next"') === true) {
      throw new Error("public-read-incomplete");
    }
    const date = Date.parse(response.headers.get("date") ?? "");
    if (!Number.isFinite(date)) {
      throw new TypeError("public-date-unavailable");
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new GitHubReadError("response-unreadable");
    }
    receipts.push({
      digest: digest(JSON.stringify(body)),
      path,
      servedAt: new Date(date).toISOString(),
    });
    return body;
  };
  const raw = await read(`/pulls/${pullRequest}`);
  const pull = parsePullRequest(raw);
  const branch = await read(`/branches/${encodeURIComponent(pull.base.ref)}`);
  const baseTip =
    isRecord(branch) &&
    isRecord(branch.commit) &&
    typeof branch.commit.sha === "string"
      ? branch.commit.sha
      : null;
  if (baseTip === null) {
    throw new Error("base-tip-unavailable");
  }
  const [compare, statuses, checkRuns, peers] = await Promise.all([
    read(`/compare/${baseTip}...${pull.head.sha}`),
    read(`/commits/${pull.head.sha}/statuses?per_page=100`),
    read(`/commits/${pull.head.sha}/check-runs?filter=all&per_page=100`),
    read(`/commits/${pull.head.sha}/pulls?per_page=100`),
  ]);
  if (
    !isRecord(raw) ||
    !isRecord(compare) ||
    !isRecord(compare.merge_base_commit) ||
    typeof compare.merge_base_commit.sha !== "string" ||
    !Array.isArray(statuses) ||
    !Array.isArray(peers) ||
    !isRecord(checkRuns) ||
    !Array.isArray(checkRuns.check_runs) ||
    typeof checkRuns.total_count !== "number" ||
    checkRuns.total_count > checkRuns.check_runs.length
  ) {
    throw new Error("public-observation-incomplete");
  }
  const observedAt = receipts
    .map((r) => r.servedAt)
    .toSorted()
    .at(-1);
  if (observedAt === undefined) {
    throw new Error("public-date-unavailable");
  }
  return {
    baseTip,
    checkRuns: Array.from(checkRuns.check_runs, (c: unknown) =>
      isRecord(c)
        ? {
            ...pick(c, [
              "id",
              "name",
              "head_sha",
              "external_id",
              "status",
              "conclusion",
              "completed_at",
              "details_url",
            ]),
            app: isRecord(c.app) ? { id: c.app.id } : null,
          }
        : c
    ),
    headPullRequests: Array.from(peers, (p: unknown) =>
      isRecord(p) ? pick(p, ["number", "state", "head", "draft", "labels"]) : p
    ),
    mergeBase: compare.merge_base_commit.sha,
    observedAt,
    pullRequest: pick(raw, [
      "base",
      "head",
      "user",
      "number",
      "state",
      "draft",
      "merged",
      "mergeable",
      "labels",
      "requested_reviewers",
      "requested_teams",
    ]),
    review: null,
    source: {
      access: "public-unauthenticated-get",
      reference: `github-public-get:${digest(JSON.stringify(receipts.toSorted((a, b) => a.path.localeCompare(b.path))))}`,
    },
    statuses: Array.from(statuses, (s: unknown) =>
      isRecord(s)
        ? pick(s, [
            "context",
            "state",
            "created_at",
            "creator",
            "target_url",
            "description",
          ])
        : s
    ),
    threads: null,
  };
};
