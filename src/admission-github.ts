import type { AdmissionQueueReadback } from "./admission-controller-types.ts";
import { parseAdmissionQueue } from "./admission-queue-response.ts";
import type { RehearsalReview } from "./admission-rehearsal-types.ts";
import { admissionCommitVerification } from "./admission-verification.ts";
import {
  admissionGitHubRequest,
  admissionJson,
  collectAuthenticatedAdmission,
} from "./authenticated-admission-observation.ts";
import type { AdmissionFetch } from "./authenticated-admission-observation.ts";
import { FORGE_ADMISSION_POLICY } from "./forge-admission-policy.ts";
import { readMainQueuePolicy } from "./gate-service/queue-rules.ts";
import { isRecord } from "./github-response.ts";

const ROOT = "https://api.github.com/repos/outfitter-dev/forge";
const SHA = /^[a-f0-9]{40}$/u;
const query = `query ForgeAdmissionQueue($number:Int!){repository(owner:"outfitter-dev",name:"forge"){nameWithOwner ref(qualifiedName:"refs/heads/main"){target{oid}} mergeQueue(branch:"main"){entries(first:100){pageInfo{hasNextPage} nodes{id baseCommit{oid} headCommit{oid} pullRequest{number}}}} pullRequest(number:$number){id number headRefOid baseRefOid baseRefName state merged mergeCommit{oid} isDraft reviewDecision labels(first:100){pageInfo{hasNextPage} nodes{name}} reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved}} mergeQueueEntry{id}}}}`;

const queueSnapshot = async (number: number, request: AdmissionFetch) => {
  const body = await admissionJson(
    await request("https://api.github.com/graphql", {
      body: JSON.stringify({ query, variables: { number } }),
      method: "POST",
    })
  );
  return parseAdmissionQueue(body, number);
};

const readRules = async (request: AdmissionFetch) => {
  const rules: unknown[] = [];
  const policy = await readMainQueuePolicy(async (page) => {
    const response = await request(
      `${ROOT}/rules/branches/main?per_page=100&page=${page}`,
      { method: "GET" }
    );
    const body = await admissionJson(response);
    if (Array.isArray(body)) {
      rules.push(...Array.from(body, (rule: unknown) => rule));
    }
    return { body, link: response.headers.get("link") };
  });
  const statusRules = rules.filter(
    (rule) => isRecord(rule) && rule.type === "required_status_checks"
  );
  const gateRequired = statusRules.some((rule) => {
    const parameters = isRecord(rule) ? rule.parameters : null;
    return (
      isRecord(parameters) &&
      parameters.strict_required_status_checks_policy === true &&
      Array.isArray(parameters.required_status_checks) &&
      parameters.required_status_checks.some(
        (check) =>
          isRecord(check) &&
          check.context === "Forge gate" &&
          check.integration_id === FORGE_ADMISSION_POLICY.forgeAppId
      )
    );
  });
  const threadsRequired = rules.some(
    (rule) =>
      isRecord(rule) &&
      rule.type === "pull_request" &&
      isRecord(rule.parameters) &&
      rule.parameters.required_review_thread_resolution === true
  );
  return { gateRequired: gateRequired && threadsRequired, policy };
};

const readTerminalChecks = async (
  sha: string,
  request: AdmissionFetch
): Promise<AdmissionQueueReadback["terminalChecks"]> => {
  const [statusesResponse, checksResponse] = await Promise.all([
    request(`${ROOT}/commits/${sha}/statuses?per_page=100`, { method: "GET" }),
    request(`${ROOT}/commits/${sha}/check-runs?filter=all&per_page=100`, {
      method: "GET",
    }),
  ]);
  if (
    [statusesResponse, checksResponse].some(
      (response) =>
        response.headers.get("link")?.includes('rel="next"') === true
    )
  ) {
    throw new Error("admission-terminal-checks-incomplete");
  }
  const [statuses, checks] = await Promise.all([
    admissionJson(statusesResponse),
    admissionJson(checksResponse),
  ]);
  if (
    !isRecord(checks) ||
    !Array.isArray(checks.check_runs) ||
    typeof checks.total_count !== "number" ||
    checks.total_count > checks.check_runs.length
  ) {
    throw new Error("admission-terminal-checks-incomplete");
  }
  return admissionCommitVerification(
    statuses,
    checks.check_runs,
    sha,
    FORGE_ADMISSION_POLICY
  );
};

const requireAdmissionResponse = (body: unknown, requestId: string) => {
  const result =
    isRecord(body) &&
    isRecord(body.data) &&
    isRecord(body.data.enqueuePullRequest)
      ? body.data.enqueuePullRequest
      : null;
  if (
    result?.clientMutationId !== requestId ||
    !isRecord(result.mergeQueueEntry) ||
    typeof result.mergeQueueEntry.id !== "string" ||
    !result.mergeQueueEntry.id
  ) {
    throw new Error("admission-response-unconfirmed");
  }
  return { queueEntryId: result.mergeQueueEntry.id, requestId };
};

/** Fixed repository and single named subject; mutation requires a separate explicit capability. */
export const createForgeAdmissionGitHub = (options: {
  pullRequest: number;
  token: string;
  readReview: () => Promise<RehearsalReview | null>;
  fetcher?: AdmissionFetch;
  allowEnqueue?: boolean;
}) => {
  if (!Number.isSafeInteger(options.pullRequest) || options.pullRequest < 1) {
    throw new Error("subject-invalid");
  }
  const request = admissionGitHubRequest(
    options.token,
    options.fetcher ?? globalThis.fetch
  );
  return {
    enqueue: async (input: {
      beforeSend: () => Promise<void>;
      pullRequest: number;
      expectedHeadOid: string;
      expectedBase: string;
      requestId: string;
    }) => {
      if (
        options.allowEnqueue !== true ||
        input.pullRequest !== options.pullRequest ||
        !SHA.test(input.expectedHeadOid) ||
        !SHA.test(input.expectedBase) ||
        !input.requestId
      ) {
        throw new Error("admission-mutation-disabled-or-out-of-scope");
      }
      const snapshot = await queueSnapshot(options.pullRequest, request);
      if (
        snapshot.head !== input.expectedHeadOid ||
        snapshot.base !== input.expectedBase ||
        !snapshot.subjectReady ||
        !snapshot.queueEnabled ||
        snapshot.merged ||
        snapshot.queued
      ) {
        throw new Error("admission-subject-changed");
      }
      const rules = await readRules(request);
      if (
        rules.policy.kind !== "enabled" ||
        !rules.policy.singleton ||
        !rules.gateRequired
      ) {
        throw new Error("admission-rules-changed");
      }
      await input.beforeSend();
      const body = await admissionJson(
        await request("https://api.github.com/graphql", {
          body: JSON.stringify({
            query:
              "mutation ForgeAdmit($input:EnqueuePullRequestInput!){enqueuePullRequest(input:$input){clientMutationId mergeQueueEntry{id}}}",
            variables: {
              input: {
                clientMutationId: input.requestId,
                expectedHeadOid: input.expectedHeadOid,
                jump: false,
                pullRequestId: snapshot.id,
              },
            },
          }),
          method: "POST",
        })
      );
      return requireAdmissionResponse(body, input.requestId);
    },
    observe: () =>
      collectAuthenticatedAdmission(
        options.pullRequest,
        request,
        options.readReview
      ),
    readQueue: async (): Promise<AdmissionQueueReadback> => {
      const snapshot = await queueSnapshot(options.pullRequest, request);
      const rules = await readRules(request);
      if (snapshot.queueEnabled !== (rules.policy.kind === "enabled")) {
        throw new Error("admission-queue-rules-disagree");
      }
      return {
        admissionRulesSatisfied:
          snapshot.subjectReady &&
          rules.gateRequired &&
          rules.policy.kind === "enabled" &&
          rules.policy.singleton,
        base: snapshot.base,
        baseRef: snapshot.baseRef,
        candidateBase: snapshot.candidateBase,
        candidateHead: snapshot.candidateHead,
        head: snapshot.head,
        mergeCommit: snapshot.mergeCommit,
        merged: snapshot.merged,
        pullRequest: options.pullRequest,
        queueEntryId: snapshot.queueEntryId,
        queued: snapshot.queued,
        terminalChecks:
          snapshot.merged &&
          snapshot.mergeCommit !== null &&
          snapshot.mergeCommit.length > 0
            ? await readTerminalChecks(snapshot.mergeCommit, request)
            : "unavailable",
      };
    },
  };
};
