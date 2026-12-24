import { expect, test } from "bun:test";

import { evaluateCommit, handleRequest } from "../src/gate-service/gate.ts";
import type { GateDeps } from "../src/gate-service/gate.ts";
import { mergeCandidates } from "../src/gate-service/merge-candidate.ts";
import { textBody } from "./fetch-fixtures.ts";
import { jsonRecord, reviewQuery } from "./json-fixtures.ts";

const CANDIDATE = "c".repeat(40);
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const REPO = "outfitter-dev/forge";
const connection = <T>(nodes: T[]) => ({
  nodes,
  pageInfo: { hasNextPage: false },
});
const queue = () => ({
  mergeQueue: {
    entries: connection([
      {
        baseCommit: { oid: BASE },
        headCommit: { oid: CANDIDATE },
        id: "entry",
        position: 1,
        pullRequest: {
          baseRefName: "main",
          baseRefOid: BASE,
          headRefName: "layer-one",
          headRefOid: HEAD,
          headRepository: { nameWithOwner: REPO },
          isDraft: false,
          labels: connection<{ name: string }>([]),
          number: 12,
          reviewDecision: null,
          reviewThreads: connection<{ isResolved: boolean }>([]),
          state: "OPEN",
        },
        state: "AWAITING_CHECKS",
      },
    ]),
  },
  ref: { target: { oid: BASE } },
});

const firstEntry = (value: ReturnType<typeof queue>) => {
  const [entry] = value.mergeQueue.entries.nodes;
  if (entry === undefined) {
    throw new Error("fixture has no queue entry");
  }
  return entry;
};

test("only a complete singleton entry binds the generated SHA to its current PR", () => {
  expect(
    mergeCandidates(queue(), REPO, { kind: "enabled", singleton: true })
  ).toEqual([
    {
      baseSha: BASE,
      behind: false,
      failedChecks: [],
      pull: { draft: false, labels: [], number: 12 },
      pullSha: HEAD,
      sha: CANDIDATE,
      unresolved: false,
    },
  ]);
  const multi = queue();
  multi.mergeQueue.entries.nodes.push(firstEntry(multi));
  expect(
    mergeCandidates(multi, REPO, { kind: "enabled", singleton: true }).every(
      (entry) => entry.failedChecks.includes("entry-chain")
    )
  ).toBe(true);
});

test.each(["entry-base", "position", "state", "repository", "labels"])(
  "a changed %s blocks the candidate",
  (change) => {
    const changed = queue();
    const entry = firstEntry(changed);
    if (change === "entry-base") {
      changed.ref.target.oid = HEAD;
    }
    if (change === "position") {
      entry.position = 2;
    }
    if (change === "state") {
      entry.state = "QUEUED";
    }
    if (change === "repository") {
      entry.pullRequest.headRepository.nameWithOwner = "other/repo";
    }
    if (change === "labels") {
      entry.pullRequest.labels.pageInfo.hasNextPage = true;
    }
    expect(
      mergeCandidates(changed, REPO, { kind: "enabled", singleton: true })[0]
        ?.failedChecks
    ).toContain(change);
  }
);

test("a pull request whose recorded base trails main still binds its candidate", () => {
  const stale = queue();
  firstEntry(stale).pullRequest.baseRefOid = "d".repeat(40);
  expect(
    mergeCandidates(stale, REPO, { kind: "enabled", singleton: true })[0]
      ?.failedChecks
  ).toEqual([]);
});

const UPPER = "e".repeat(40);
const stack = (upper: { base?: string; target?: string } = {}) => {
  const value = queue();
  const first = firstEntry(value);
  value.mergeQueue.entries.nodes.push({
    ...first,
    baseCommit: { oid: upper.base ?? CANDIDATE },
    headCommit: { oid: UPPER },
    id: "upper",
    position: 2,
    pullRequest: {
      ...first.pullRequest,
      baseRefName: upper.target ?? "layer-one",
      headRefName: "layer-two",
      headRefOid: "d".repeat(40),
      number: 13,
    },
  });
  return value;
};
const policy = { kind: "enabled", singleton: true } as const;

test("a queued stack lands its first layer and holds the next behind it (FOR-150)", () => {
  expect(
    mergeCandidates(stack(), REPO, policy).map(
      ({ behind, failedChecks, sha }) => ({ behind, failedChecks, sha })
    )
  ).toEqual([
    { behind: false, failedChecks: [], sha: CANDIDATE },
    { behind: true, failedChecks: [], sha: UPPER },
  ]);
});

test("a stacked layer built on anything but the candidate below fails the chain", () => {
  for (const candidate of mergeCandidates(
    stack({ base: BASE }),
    REPO,
    policy
  )) {
    expect(candidate.failedChecks).toContain("entry-chain");
  }
});

test("a stacked layer targeting a branch other than the layer below fails", () => {
  const [lower, upper] = mergeCandidates(
    stack({ target: "elsewhere" }),
    REPO,
    policy
  );
  expect(lower?.failedChecks).toEqual([]);
  expect(upper?.failedChecks).toEqual(["target"]);
});

test("a first entry still targeting its merged layer's branch waits for the retarget", () => {
  const value = queue();
  firstEntry(value).pullRequest.baseRefName = "layer-zero";
  expect(mergeCandidates(value, REPO, policy)).toMatchObject([
    { behind: true, failedChecks: [], sha: CANDIDATE },
  ]);
});

test("a landed layer still listed keeps the layer above it waiting", () => {
  const value = stack();
  value.ref.target.oid = CANDIDATE;
  expect(
    mergeCandidates(value, REPO, policy).map(
      ({ behind, failedChecks, sha }) => ({ behind, failedChecks, sha })
    )
  ).toEqual([
    { behind: false, failedChecks: [], sha: CANDIDATE },
    { behind: true, failedChecks: [], sha: UPPER },
  ]);
});

test("a landed prefix does not excuse an upper layer built elsewhere", () => {
  const value = stack({ base: BASE });
  value.ref.target.oid = CANDIDATE;
  for (const candidate of mergeCandidates(value, REPO, policy)) {
    expect(candidate.failedChecks).toContain("entry-chain");
  }
});

test("a built entry with a gap in queue positions fails closed", () => {
  const value = stack();
  const [, upper] = value.mergeQueue.entries.nodes;
  if (upper !== undefined) {
    upper.position = 3;
  }
  for (const candidate of mergeCandidates(value, REPO, policy)) {
    expect(candidate.failedChecks).toContain("entry-chain");
  }
});

const harness = async (
  reads: unknown[] = [queue()],
  prState = "success",
  pullTarget = "main"
) => {
  const key = await crypto.subtle.generateKey(
    {
      hash: "SHA-256",
      modulusLength: 2048,
      name: "RSASSA-PKCS1-v1_5",
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    false,
    ["sign", "verify"]
  );
  const posted: Record<string, unknown>[] = [];
  const pending: Promise<unknown>[] = [];
  const logs: Record<string, unknown>[] = [];
  let currentPrState = prState;
  let candidateState = "success";
  let read = 0;
  const deps: GateDeps = {
    env: {
      BUILDKITE_STATUS_CONTEXT: "buildkite/forge-check",
      BUILDKITE_STATUS_CREATOR_ID: "157537426",
      FORGE_HOLD_LABEL: "forge:hold",
      FORGE_REPOSITORY: REPO,
      GITHUB_APP_CLIENT_ID: "fixture",
      GITHUB_APP_PRIVATE_KEY: key.privateKey,
      GITHUB_ORGANIZATION: "outfitter-dev",
      GITHUB_WEBHOOK_SECRET: "fixture",
      PUBLIC_URL: "https://example.com",
    },
    fetch: (input, init) => {
      if (input.endsWith("/pulls/12")) {
        return Promise.resolve(
          Response.json({
            base: { ref: pullTarget, repo: { full_name: REPO } },
            head: { repo: { full_name: REPO }, sha: HEAD },
            merged: false,
            number: 12,
            state: "open",
          })
        );
      }
      if (input.endsWith("/installation")) {
        return Promise.resolve(Response.json({ id: 1 }));
      }
      if (input.endsWith("/access_tokens")) {
        return Promise.resolve(Response.json({ token: "fixture" }));
      }
      if (input.includes("/rules/branches/main?")) {
        return Promise.resolve(
          Response.json([
            {
              parameters: { max_entries_to_build: 1, max_entries_to_merge: 1 },
              type: "merge_queue",
            },
          ])
        );
      }
      if (input.endsWith("/graphql")) {
        const payload = reviewQuery(textBody(init?.body ?? "{}"));
        if (payload !== null) {
          return Promise.resolve(
            Response.json({
              data: {
                repository: {
                  pullRequest: {
                    headRefOid: HEAD,
                    number: payload.number,
                    reviewDecision: null,
                    reviewThreads: {
                      nodes: [],
                      pageInfo: { endCursor: null, hasNextPage: false },
                    },
                    state: "OPEN",
                  },
                },
              },
            })
          );
        }
        const value = reads[Math.min(read, reads.length - 1)];
        read += 1;
        return Promise.resolve(
          value === "error"
            ? new Response("unavailable", { status: 503 })
            : Response.json({ data: { repository: value } })
        );
      }
      if (input.includes("/pulls?")) {
        return Promise.resolve(
          Response.json(
            input.includes(HEAD)
              ? [
                  {
                    draft: false,
                    head: { repo: { full_name: REPO }, sha: HEAD },
                    labels: [],
                    number: 12,
                    state: "open",
                  },
                ]
              : []
          )
        );
      }
      if (input.includes("/statuses?")) {
        return Promise.resolve(
          Response.json([
            {
              context: "buildkite/forge-check",
              created_at: "2026-12-07T15:00:00Z",
              creator: { id: 157_537_426 },
              state: input.includes(HEAD) ? currentPrState : candidateState,
            },
          ])
        );
      }
      if (input.endsWith("/check-runs")) {
        posted.push(jsonRecord(textBody(init?.body)));
        return Promise.resolve(Response.json({ id: posted.length }));
      }
      return Promise.resolve(new Response("unexpected", { status: 500 }));
    },
    log: (event) => {
      logs.push(event);
    },
    now: () => Date.parse("2026-12-07T15:00:05Z"),
    sleep: () => Promise.resolve(),
    waitUntil: (work) => {
      pending.push(work);
    },
  };
  return {
    deps,
    logs,
    pending,
    posted,
    setCandidateState: (state: string) => {
      candidateState = state;
    },
    setPrState: (state: string) => {
      currentPrState = state;
    },
  };
};

test("passing generated and PR builds report on the generated SHA", async () => {
  const { deps, posted } = await harness();
  await evaluateCommit(deps, CANDIDATE);
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({
    conclusion: "success",
    head_sha: CANDIDATE,
  });
});

test("positive PR evaluation defers when queue classification is unavailable", async () => {
  const { deps, posted } = await harness(["error"]);
  expect(evaluateCommit(deps, HEAD)).rejects.toThrow("merge queue read");
  expect(posted).toHaveLength(0);
});

test.each(["failure", "pending"])(
  "a %s current PR build blocks a green generated build",
  async (state) => {
    const { deps, posted } = await harness([queue()], state);
    await evaluateCommit(deps, CANDIDATE);
    expect(posted[0]).toMatchObject(
      state === "pending"
        ? { status: "in_progress" }
        : { conclusion: "failure" }
    );
  }
);

test.each(["removed", "error", "held", "thread", "new-head", "draft"])(
  "a candidate %s during the write is corrected to failure",
  async (change) => {
    const changed = queue();
    if (change === "new-head") {
      firstEntry(changed).pullRequest.headRefOid = "d".repeat(40);
    }
    if (change === "draft") {
      firstEntry(changed).pullRequest.isDraft = true;
    }
    if (change === "held") {
      firstEntry(changed).pullRequest.labels = connection([
        { name: "forge:hold" },
      ]);
    }
    if (change === "thread") {
      firstEntry(changed).pullRequest.reviewThreads = connection([
        { isResolved: false },
      ]);
    }
    let after: unknown = changed;
    if (change === "removed") {
      after = { mergeQueue: null };
    }
    if (change === "error") {
      after = "error";
    }
    const { deps, posted } = await harness([queue(), after]);
    const result = await evaluateCommit(deps, CANDIDATE);
    expect(result).toMatchObject({ corrected: true, outcome: "reported" });
    expect(posted.map((check) => check.conclusion)).toEqual([
      "success",
      "failure",
    ]);
    if (change === "error" || change === "new-head") {
      expect(posted[1]).toHaveProperty(
        "output.summary",
        expect.stringContaining("recheck-unavailable")
      );
    }
  }
);

const statusRequest = async (state: string, sha = HEAD) => {
  const body = JSON.stringify({
    context: "buildkite/forge-check",
    repository: { full_name: REPO },
    sha,
    state,
  });
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode("fixture"),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"]
  );
  const signature = Array.from(
    new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body))),
    (byte) => byte.toString(16).padStart(2, "0")
  ).join("");
  return new Request("https://example.com/webhooks/github", {
    body,
    headers: {
      "x-github-event": "status",
      "x-hub-signature-256": `sha256=${signature}`,
    },
    method: "POST",
  });
};

test.each(["failure", "pending"])(
  "a source PR rebuild becoming %s invalidates an existing candidate pass",
  async (state) => {
    const { deps, pending, posted, setPrState } = await harness();
    await evaluateCommit(deps, CANDIDATE);
    setPrState(state);
    await handleRequest(await statusRequest(state), deps);
    await Promise.all(pending);
    expect(
      posted
        .filter((check) => check.head_sha === CANDIDATE)
        .map((check) => check.conclusion)
    ).toEqual(["success", state === "pending" ? undefined : "failure"]);
  }
);

test("a pending generated build on a candidate whose PR base trails main waits", async () => {
  const stale = queue();
  firstEntry(stale).pullRequest.baseRefOid = "d".repeat(40);
  const { deps, logs, posted, setCandidateState } = await harness([stale]);
  setCandidateState("pending");
  await evaluateCommit(deps, CANDIDATE);
  const read = logs.find((entry) => entry.event === "gate.candidate-read");
  expect(read).toMatchObject({ failedChecks: [] });
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({
    head_sha: CANDIDATE,
    status: "in_progress",
  });
  expect(posted[0]).not.toHaveProperty("conclusion");
});

test("a pending generated build invalidates its previous gate pass", async () => {
  const { deps, pending, posted, setCandidateState } = await harness();
  await evaluateCommit(deps, CANDIDATE);
  setCandidateState("pending");
  await handleRequest(await statusRequest("pending", CANDIDATE), deps);
  await Promise.all(pending);
  expect(
    posted
      .filter((check) => check.head_sha === CANDIDATE)
      .map((check) => check.conclusion)
  ).toEqual(["success", undefined]);
  expect(posted.at(-1)).toMatchObject({ status: "in_progress" });
  expect(posted.at(-1)).not.toHaveProperty("conclusion");
});

test("a pending PR build invalidates its previous gate pass", async () => {
  const { deps, pending, posted, setPrState } = await harness();
  await evaluateCommit(deps, HEAD);
  setPrState("pending");
  await handleRequest(await statusRequest("pending"), deps);
  await Promise.all(pending);
  expect(
    posted
      .filter((check) => check.head_sha === HEAD)
      .map((check) => check.conclusion)
  ).toEqual(["success", undefined]);
  expect(posted.at(-1)).toMatchObject({ status: "in_progress" });
  expect(posted.at(-1)).not.toHaveProperty("conclusion");
});

test("a live entry advancing to MERGEABLE preserves its passing gate", async () => {
  const advanced = queue();
  firstEntry(advanced).state = "MERGEABLE";
  const { deps, posted } = await harness([queue(), advanced]);
  expect(await evaluateCommit(deps, CANDIDATE)).toMatchObject({
    corrected: false,
  });
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({ conclusion: "success" });
});

test("a null-head waiting entry queues behind the live entrant without binding a generated SHA (FOR-149)", () => {
  const built = queue();
  const waiting = { ...firstEntry(built), headCommit: null, position: 2 };
  const repository = {
    ...built,
    mergeQueue: { entries: connection([firstEntry(built), waiting]) },
  };
  expect(
    mergeCandidates(repository, REPO, { kind: "enabled", singleton: true })
  ).toMatchObject([{ failedChecks: [], sha: CANDIDATE }]);
  repository.mergeQueue.entries.nodes = [waiting];
  expect(
    mergeCandidates(repository, REPO, { kind: "enabled", singleton: true })
  ).toEqual([]);
});

test.each([undefined, {}, { oid: "invalid" }])(
  "a malformed head identity stays fail closed: %j",
  (headCommit) => {
    const built = queue();
    const repository = {
      ...built,
      mergeQueue: {
        entries: connection([{ ...firstEntry(built), headCommit }]),
      },
    };
    expect(() =>
      mergeCandidates(repository, REPO, { kind: "enabled", singleton: true })
    ).toThrow("identity is incomplete");
  }
);

test("a null-head entry with malformed PR identity stays fail closed", () => {
  const built = queue();
  const entry = firstEntry(built);
  const repository = {
    ...built,
    mergeQueue: {
      entries: connection([
        {
          ...entry,
          headCommit: null,
          pullRequest: { ...entry.pullRequest, headRefOid: "invalid" },
        },
      ]),
    },
  };
  expect(() =>
    mergeCandidates(repository, REPO, { kind: "enabled", singleton: true })
  ).toThrow("identity is incomplete");
});

test("a waiting competitor appearing during the write keeps the live pass (FOR-149)", async () => {
  const changed = queue();
  const first = firstEntry(changed);
  const waiting = {
    ...first,
    headCommit: null,
    position: 2,
    pullRequest: {
      ...first.pullRequest,
      headRefOid: "d".repeat(40),
      number: 13,
    },
  };
  const { deps, logs, posted } = await harness([
    queue(),
    { ...changed, mergeQueue: { entries: connection([first, waiting]) } },
  ]);
  await evaluateCommit(deps, CANDIDATE);
  const member = {
    base: BASE,
    candidate: CANDIDATE,
    head: HEAD,
    number: 12,
  };
  const reads = logs.filter((entry) => entry.event === "gate.candidate-read");
  expect(reads).toMatchObject([
    { failedChecks: [], members: [member] },
    {
      failedChecks: [],
      main: BASE,
      members: [
        member,
        { ...member, candidate: null, head: "d".repeat(40), number: 13 },
      ],
      policy: { kind: "enabled", singleton: true },
      repository: REPO,
      sha: CANDIDATE,
    },
  ]);
  expect(posted.map((check) => check.conclusion)).toEqual(["success"]);
});

test("a second built entry that does not chain is corrected", async () => {
  const changed = queue();
  const first = firstEntry(changed);
  const built = {
    ...first,
    headCommit: { oid: "e".repeat(40) },
    position: 2,
    pullRequest: {
      ...first.pullRequest,
      headRefOid: "d".repeat(40),
      number: 13,
    },
  };
  const { deps, posted } = await harness([
    queue(),
    { ...changed, mergeQueue: { entries: connection([first, built]) } },
  ]);
  await evaluateCommit(deps, CANDIDATE);
  expect(posted.map((check) => check.conclusion)).toEqual([
    "success",
    "failure",
  ]);
  expect(posted[1]).toHaveProperty(
    "output.summary",
    expect.stringContaining("entry-chain")
  );
});

test("policy and entry failures are distinct and do not expose untrusted text", async () => {
  const changed = queue();
  const entry = firstEntry(changed);
  entry.state = "untrusted text";
  entry.pullRequest.baseRefName = "untrusted text";
  entry.pullRequest.state = "CLOSED";
  entry.pullRequest.reviewThreads.pageInfo.hasNextPage = true;
  expect(
    mergeCandidates(changed, REPO, { kind: "enabled", singleton: false })[0]
      ?.failedChecks
  ).toEqual(["open", "queue-policy", "state", "threads"]);
  const { deps, logs, posted } = await harness([changed]);
  await evaluateCommit(deps, CANDIDATE);
  // The listing alone leaves `threads` failed; the gate then reads the pull
  // request's threads to the end, which this harness answers completely.
  expect(logs[0]).toMatchObject({
    failedChecks: ["open", "state"],
  });
  expect(posted[0]).toMatchObject({ conclusion: "failure" });
  expect(JSON.stringify({ logs, posted })).not.toContain("untrusted text");
});

test("a candidate waiting on its stack retarget publishes a pending check (FOR-150)", async () => {
  const waiting = queue();
  firstEntry(waiting).pullRequest.baseRefName = "layer-zero";
  const { deps, posted } = await harness([waiting, waiting]);
  await evaluateCommit(deps, CANDIDATE);
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({
    output: {
      title: "Waiting: the merge candidate is queued behind the layer below it",
    },
    status: "in_progress",
  });
});

test("a front entry the exact PR read still shows off main waits (FOR-150)", async () => {
  const { deps, posted } = await harness(
    [queue(), queue()],
    "success",
    "layer-zero"
  );
  await evaluateCommit(deps, CANDIDATE);
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({
    output: {
      title: "Waiting: the merge candidate is queued behind the layer below it",
    },
    status: "in_progress",
  });
});
