import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { GATE_NAMES, VERIFICATION_GATES } from "../src/index.ts";
import type { GateName } from "../src/index.ts";
import { finding, policyV2 } from "./agent-review-fixtures.ts";
import { BASE, HEAD, REPOSITORY } from "./evidence-fixtures.ts";
import { expectUnknown } from "./expect-unknown.ts";
import {
  APPROVED_AT,
  cleanReview,
  gatePolicy,
  HOLD,
  pass,
  PULL_REQUEST,
  pullRequest,
  receipt,
  SERVED,
  source,
  SERVED_EARLY,
} from "./gate-fixtures.ts";
import type { GateScript } from "./gate-fixtures.ts";
import {
  cleanupGateWorkspace,
  RUN_ID,
  LEDGER_NAME,
  workspace,
  gateArgs,
  run,
  evaluated,
  notCollected,
  gate,
  seedLedger,
  ledgerText,
} from "./gate-test-harness.ts";
import type { Workspace, Ran } from "./gate-test-harness.ts";
import {
  actorResponse,
  reviewRequestedEvent,
  reviewResponse,
  threadPageResponse,
} from "./github-fixtures.ts";

// Every test starts Bun as a subprocess, some of them several times, and CI
// and shared machines can be slow to start one.
setDefaultTimeout(30_000);

/** Stands for file content and exception text that must never be repeated. */
const MARKER = "private-input-marker";

afterEach(cleanupGateWorkspace);

/** Exit 1 with exactly these gates failed, in gate order. */
const expectOnlyFailed = (ran: Ran, ...failed: GateName[]) => {
  const document = evaluated(ran);
  expect(ran.exitCode).toBe(failed.length === 0 ? 0 : 1);
  expect(document.evaluation.gates.map((item) => item.name)).toEqual([
    ...GATE_NAMES,
  ]);
  expect(
    document.evaluation.gates
      .filter((item) => item.conclusion !== "success")
      .map((item) => item.name)
  ).toEqual(failed);
};

/** The collector's reads in the order it makes them: two passes of four. */
const READS = [
  `GET /repos/${REPOSITORY}/pulls/${PULL_REQUEST}/reviews`,
  `GET /repos/${REPOSITORY}/pulls/${PULL_REQUEST}`,
  `GET /repos/${REPOSITORY}/issues/${PULL_REQUEST}/timeline`,
  "POST /graphql",
  `GET /repos/${REPOSITORY}/pulls/${PULL_REQUEST}`,
  `GET /repos/${REPOSITORY}/pulls/${PULL_REQUEST}/reviews`,
  `GET /repos/${REPOSITORY}/issues/${PULL_REQUEST}/timeline`,
  "POST /graphql",
];
const made = (ran: Ran) =>
  ran.requests.map(
    (request) => `${request.method} ${new URL(request.url).pathname}`
  );

/** Each verification gate answered by its own declared check. */
const SEPARATE = { build: "build", lint: "lint", test: "test" };
const separateReceipts = () => VERIFICATION_GATES.map((name) => receipt(name));

test("a pull request that passes every gate is eligible and exits 0", () => {
  const ws = workspace();
  const ran = run(ws, gateArgs(ws));
  expect(ran.exitCode).toBe(0);
  expectOnlyFailed(ran);
  const document = evaluated(ran);
  expect(document).toMatchObject({
    eligible: true,
    rejectedReceipts: [],
    runId: RUN_ID,
    subject: {
      baseSha: BASE,
      headSha: HEAD,
      pullRequest: PULL_REQUEST,
      repository: REPOSITORY,
    },
  });
  expect(Object.keys(document).toSorted()).toEqual([
    "eligible",
    "evaluation",
    "kind",
    "rejectedReceipts",
    "runId",
    "schemaVersion",
    "status",
    "subject",
  ]);
  expect(document.evaluation).toMatchObject({
    agentReview: [{ disposition: "satisfied", pullRequest: PULL_REQUEST }],
    input: {
      facts: {
        event: "pull_request",
        pullRequest: {
          provenance: { ...policyV2().collector, runId: RUN_ID },
          ...cleanReview(),
        },
      },
      policy: policyV2(),
    },
    schemaVersion: 2,
    status: "evaluated",
  });
  expect(made(ran)).toEqual(READS);
  expect(JSON.parse(ledgerText(ws))).toEqual({
    observedRevision: {
      baseSha: BASE,
      headSha: HEAD,
      observedAt: "2024-01-01T01:00:00Z",
    },
    requiredReviewers: [],
    reviewBindings: {},
    reviewFindings: { findings: [], recorded: true },
  });
  expect(readdirSync(ws.state)).toEqual(["review-ledger"]);
  expect(readdirSync(ws.ledgerDirectory)).toEqual([`${LEDGER_NAME}.json`]);
});

test("input files resolve against the working directory, as a person at a terminal names them", () => {
  const ws = workspace();
  const args = gateArgs(ws).map((argument) =>
    argument.startsWith(ws.inputs)
      ? path.relative(ws.inputs, argument)
      : argument
  );
  // The state directory must still be outside the working directory.
  expect(run(ws, args, { cwd: ws.inputs }).exitCode).toBe(0);
});

test.each(VERIFICATION_GATES)(
  "a failed %s receipt fails that gate alone, and exits 1",
  (name) => {
    const ws = workspace();
    const receipts = VERIFICATION_GATES.map((id) =>
      receipt(
        id,
        id === name
          ? {
              diagnostic: "command-failed-unclassified",
              exitCode: 1,
              outcome: "failed",
            }
          : {}
      )
    );
    const ran = run(
      ws,
      gateArgs(ws, { policy: gatePolicy({ checks: SEPARATE }), receipts })
    );
    expectOnlyFailed(ran, name, "mergeability");
    expect(gate(ran, name).codes).toEqual(["check-not-passed"]);
    expect(gate(ran, "mergeability").codes).toEqual(["gate-blocked"]);
    expect(evaluated(ran).rejectedReceipts).toEqual([]);
  }
);

test.each(VERIFICATION_GATES)(
  "a missing %s receipt fails that gate alone, and exits 1",
  (name) => {
    const ws = workspace();
    const receipts = separateReceipts().filter(
      (item) => item.check?.id !== name
    );
    const ran = run(
      ws,
      gateArgs(ws, { policy: gatePolicy({ checks: SEPARATE }), receipts })
    );
    expectOnlyFailed(ran, name, "mergeability");
    expect(gate(ran, name).codes).toEqual(["missing-evidence"]);
  }
);

test("no receipt at all fails all three verification gates", () => {
  const ws = workspace();
  const ran = run(ws, gateArgs(ws, { receipts: [] }));
  expectOnlyFailed(ran, "lint", "test", "build", "mergeability");
});

test("without review evidence the agent-review gate fails for lack of evidence", () => {
  const ws = workspace();
  const ran = run(ws, gateArgs(ws, { review: null }));
  expectOnlyFailed(ran, "agent-review", "mergeability");
  expect(gate(ran, "agent-review").codes).toContain("missing-evidence");
  expect(gate(ran, "agent-review").paths).toContain(
    "facts.pullRequest.reviewFindings"
  );
  expect(evaluated(ran).evaluation.input.facts).toMatchObject({
    pullRequest: {
      agentReviews: [],
      reviewFindings: { findings: [], recorded: false },
      reviewLadder: null,
    },
  });
});

test("a finding the review evidence leaves unresolved fails agent-review alone", () => {
  const ws = workspace();
  const review = {
    ...cleanReview(),
    reviewFindings: { findings: [finding()], recorded: true },
  };
  const ran = run(ws, gateArgs(ws, { review }));
  expectOnlyFailed(ran, "agent-review", "mergeability");
  expect(gate(ran, "agent-review").codes).toContain("blocking-findings");
});

test("a receipt for another head fails its gates as a subject mismatch", () => {
  const ws = workspace();
  const moved = source("d".repeat(40));
  const stale = receipt("check", { sourceAfter: moved, sourceBefore: moved });
  const ran = run(ws, gateArgs(ws, { receipts: [stale] }));
  expectOnlyFailed(ran, "lint", "test", "build", "mergeability");
  expect(gate(ran, "lint").codes).toEqual(["subject-mismatch"]);
});

test("a requested reviewer who has not approved fails human-review alone", () => {
  const ws = workspace();
  const waiting = pass({
    pullRequest: {
      body: pullRequest({ requested_reviewers: [actorResponse()] }),
      date: SERVED,
    },
    timeline: { body: [reviewRequestedEvent()] },
  });
  const ran = run(ws, gateArgs(ws), { script: { passes: [waiting] } });
  expectOnlyFailed(ran, "human-review", "mergeability");
  expect(gate(ran, "human-review").codes).toEqual(["approval-required"]);
});

/** GitHub serving this pull request on both passes. */
const serving = (overrides: Record<string, unknown>): GateScript => ({
  passes: [
    pass({ pullRequest: { body: pullRequest(overrides), date: SERVED } }),
  ],
});
const labelled = (name: string) => serving({ labels: [{ id: 9, name }] });

test.each<[string, GateScript, string]>([
  ["a draft", serving({ draft: true }), "draft"],
  [
    "an unresolved review thread",
    {
      passes: [pass({ threads: { body: threadPageResponse([true, false]) } })],
    },
    "unresolvedThreads",
  ],
  ["the hold label, in any case", labelled("Forge:Hold"), "mergeAuthorized"],
  [
    "a head in a fork",
    serving({ head: { ref: "feature", repo: { id: 200 }, sha: HEAD } }),
    "mergeAuthorized",
  ],
  [
    "a head whose fork was deleted",
    serving({ head: { ref: "feature", repo: null, sha: HEAD } }),
    "mergeAuthorized",
  ],
  [
    "a pull request GitHub does not find mergeable",
    serving({ mergeable: false }),
    "mergeable",
  ],
  [
    "a pull request whose mergeability GitHub has not computed",
    serving({ mergeable: null }),
    "mergeable",
  ],
])("%s fails mergeability alone", (_name, script, field) => {
  const ws = workspace();
  const ran = run(ws, gateArgs(ws), { script });
  expectOnlyFailed(ran, "mergeability");
  expect(gate(ran, "mergeability")).toEqual({
    codes: ["landing-blocked"],
    paths: [`facts.pullRequest.${field}`],
  });
});

test("a closed pull request is not eligible", () => {
  const ws = workspace();
  const ran = run(ws, gateArgs(ws), { script: serving({ state: "closed" }) });
  expectOnlyFailed(ran, "mergeability");
  expect(gate(ran, "mergeability").paths).toContain("facts.pullRequest.open");
});

test("the hold label is the policy's, and no other label holds", () => {
  const policy = gatePolicy({
    mergeAuthorization: {
      holdLabel: "needs owner",
      rule: "same-repository-unless-held",
    },
  });
  const held = workspace();
  const blocked = run(held, gateArgs(held, { policy }), {
    script: labelled("needs owner"),
  });
  expectOnlyFailed(blocked, "mergeability");
  expect(gate(blocked, "mergeability").paths).toEqual([
    "facts.pullRequest.mergeAuthorized",
  ]);
  const free = workspace();
  expectOnlyFailed(
    run(free, gateArgs(free, { policy }), { script: labelled(HOLD) })
  );
});

test("an approval submitted after the first run's snapshot passes human-review on the second run", () => {
  const requested = { body: [reviewRequestedEvent()] };
  const first = {
    passes: [
      pass({
        pullRequest: {
          body: pullRequest({ requested_reviewers: [actorResponse()] }),
          date: SERVED_EARLY,
        },
        timeline: requested,
      }),
    ],
  };
  const second = {
    passes: [
      pass({
        reviews: { body: [reviewResponse({ submitted_at: APPROVED_AT })] },
        timeline: requested,
      }),
    ],
  };
  const ws = workspace();
  const before = run(ws, gateArgs(ws), { script: first });
  expectOnlyFailed(before, "human-review", "mergeability");
  expect(JSON.parse(ledgerText(ws))).toMatchObject({
    observedRevision: { observedAt: "2024-01-01T00:05:00Z" },
    requiredReviewers: [{ id: 7, kind: "user", login: "reviewer" }],
    reviewBindings: {},
  });
  const after = run(ws, gateArgs(ws), { script: second });
  expectOnlyFailed(after);
  expect(after.exitCode).toBe(0);
  expect(JSON.parse(ledgerText(ws))).toMatchObject({
    observedRevision: { observedAt: "2024-01-01T00:05:00Z" },
    reviewBindings: {
      "900": { observedAt: "2024-01-01T00:05:00Z", submittedAt: APPROVED_AT },
    },
  });

  // The same facts without the first run's ledger: the approval has no
  // recorded snapshot before it, so it binds to nothing.
  const fresh = workspace();
  const unbound = run(fresh, gateArgs(fresh), { script: second });
  expectOnlyFailed(unbound, "human-review", "mergeability");
  expect(gate(unbound, "human-review").codes).toEqual(["approval-required"]);
});

test("rejected receipts are reported by flag position and code, and their gates lack evidence", () => {
  const ws = workspace();
  const [lint, , build] = separateReceipts();
  const receipts = [
    lint,
    { [MARKER]: true },
    receipt("test", { repository: null }),
    build,
    receipt("unmapped"),
    [MARKER],
  ];
  const ran = run(
    ws,
    gateArgs(ws, { policy: gatePolicy({ checks: SEPARATE }), receipts })
  );
  expectOnlyFailed(ran, "test", "mergeability");
  expect(evaluated(ran).rejectedReceipts).toEqual([
    { code: "malformed-receipt", index: 1 },
    { code: "repository-missing", index: 2 },
    { code: "check-unmapped", index: 4 },
    { code: "malformed-receipt", index: 5 },
  ]);
  expect(gate(ran, "test").codes).toEqual(["missing-evidence"]);
  expect(ran.stdout).not.toContain(MARKER);
});

const everyRead = (response: { body: unknown; status?: number }) =>
  pass({
    pullRequest: response,
    reviews: response,
    threads: response,
    timeline: response,
  });

test.each<[string, GateScript, Record<string, unknown>, number]>([
  [
    "GitHub answers 404",
    { passes: [everyRead({ body: { message: MARKER }, status: 404 })] },
    {
      collection: { reason: "read-failed", status: "unavailable" },
      read: { code: "request-failed", status: 404 },
    },
    1,
  ],
  [
    "GitHub answers with a rate limit after the first read",
    {
      passes: [
        pass({
          pullRequest: { body: { message: MARKER }, status: 403 },
        }),
      ],
    },
    {
      collection: { reason: "read-failed", status: "unavailable" },
      read: { code: "request-failed", status: 403 },
    },
    2,
  ],
  [
    "GitHub answers with a redirect, as it does for a renamed repository",
    { passes: [everyRead({ body: { message: MARKER }, status: 301 })] },
    {
      collection: { reason: "read-failed", status: "unavailable" },
      read: { code: "request-failed", status: null },
    },
    1,
  ],
  [
    "a response reports a followed redirect",
    { passes: [pass({ reviews: { body: [], redirected: true } })] },
    {
      collection: { reason: "read-failed", status: "unavailable" },
      read: { code: "redirected", status: null },
    },
    1,
  ],
  [
    "the pull request response has no usable Date header",
    { passes: [pass({ pullRequest: { body: pullRequest() } })] },
    {
      collection: { reason: "read-failed", status: "unavailable" },
      read: { code: "date-header-unreadable", status: null },
    },
    2,
  ],
  [
    "the pull request changes between the two passes",
    {
      passes: [
        pass(),
        pass({
          pullRequest: {
            body: pullRequest({
              head: { ref: "feature", repo: { id: 100 }, sha: "c".repeat(40) },
            }),
            date: SERVED,
          },
        }),
      ],
    },
    {
      collection: { reason: "pull-request-changed", status: "changed" },
      read: null,
    },
    5,
  ],
  [
    "the response is for another repository",
    {
      passes: [
        pass({
          pullRequest: {
            body: pullRequest({
              base: {
                ref: "main",
                repo: { full_name: "example/other", id: 100 },
                sha: BASE,
              },
            }),
            date: SERVED,
          },
        }),
      ],
    },
    {
      collection: { reason: "repository-mismatch", status: "mismatch" },
      read: null,
    },
    2,
  ],
  [
    "a response does not parse",
    {
      passes: [
        pass({ reviews: { body: [reviewResponse({ state: MARKER })] } }),
      ],
    },
    {
      collection: {
        path: "reviews[0].state",
        reason: "response-unreadable",
        status: "unreadable",
      },
      read: null,
    },
    1,
  ],
])(
  "when %s the pull request is not collected: exit 3 and the ledger is untouched",
  (_name, script, expected, requestCount) => {
    const ws = workspace();
    const before = seedLedger(ws);
    const ran = run(ws, gateArgs(ws), { script });
    expect(ran.exitCode).toBe(3);
    expectUnknown(notCollected(ran)).toStrictEqual({
      kind: "forge-gate",
      schemaVersion: 2,
      stage: "collection",
      status: "not-collected",
      ...expected,
    });
    expect(ran.requests).toHaveLength(requestCount);
    expect(ran.stdout).not.toContain(MARKER);
    expect(ledgerText(ws)).toBe(before);
    expect(readdirSync(ws.ledgerDirectory)).toEqual([`${LEDGER_NAME}.json`]);
  }
);

test("a failed collection with no stored ledger creates nothing in the state directory", () => {
  const ws = workspace();
  const ran = run(ws, gateArgs(ws), {
    script: { passes: [everyRead({ body: {}, status: 500 })] },
  });
  expect(notCollected(ran).stage).toBe("collection");
  expect(existsSync(ws.state)).toBe(false);
});

test.each<[string, (ws: Workspace) => string, string]>([
  [
    "is not JSON",
    (ws) => {
      mkdirSync(ws.ledgerDirectory, { recursive: true });
      writeFileSync(ws.ledgerFile, `{"${MARKER}":`);
      return ledgerText(ws);
    },
    "entry-invalid",
  ],
  [
    "breaks a rule",
    (ws) => {
      mkdirSync(ws.ledgerDirectory, { recursive: true });
      writeFileSync(ws.ledgerFile, JSON.stringify({ [MARKER]: MARKER }));
      return ledgerText(ws);
    },
    "entry-invalid",
  ],
  [
    "is ahead of the clock",
    (ws) => seedLedger(ws, "2999-01-01T00:00:00Z"),
    "entry-ahead-of-clock",
  ],
])(
  "a stored ledger that %s stops the run before GitHub is read: exit 3",
  (_name, seed, code) => {
    const ws = workspace();
    const before = seed(ws);
    const ran = run(ws, gateArgs(ws));
    expect(ran.exitCode).toBe(3);
    expectUnknown(notCollected(ran)).toStrictEqual({
      code,
      kind: "forge-gate",
      schemaVersion: 2,
      stage: "ledger-read",
      status: "not-collected",
    });
    expect(ran.requests).toEqual([]);
    expect(ran.stdout).not.toContain(MARKER);
    expect(ran.stdout).not.toContain(ws.state);
    expect(ledgerText(ws)).toBe(before);
  }
);
