import { expect, test } from "bun:test";

import type {
  AdmissionObservation,
  AdmissionRehearsalInput,
} from "../src/admission-rehearsal-types.ts";
import { rehearseAdmission } from "../src/admission-rehearsal.ts";
import {
  admissionObservation,
  rawCheck,
  rawPull,
  rawStatus,
  rehearsal,
  rehearsalPolicy,
  threadPull,
} from "./admission-rehearsal-fixtures.ts";
import { BASE, HEAD, threadResponse } from "./github-fixtures.ts";

test("an ordinary exact, reviewed head yields only a read-only proposal", () => {
  const input = rehearsal();
  const original = JSON.stringify(input);
  const result = rehearseAdmission(input, rehearsalPolicy);
  expect(result.eligiblePrefix).toEqual([12]);
  expect(result.disposition).toBe("would-admit-prefix");
  expect(result.mutationCapability).toBe(false);
  expect(result.landingConfirmed).toBe(false);
  expect(result.layers[0]?.threadCapture.access).toEqual([
    "brokered-read-with-writer-grants",
    "brokered-read-with-writer-grants",
  ]);
  expect(JSON.stringify(input)).toBe(original);
  expect(
    rehearseAdmission(structuredClone(input), rehearsalPolicy).identity
  ).toBe(result.identity);
  input.delivery = { base: BASE, head: HEAD, id: "duplicate-event" };
  expect(
    rehearseAdmission(structuredClone(input), rehearsalPolicy).identity
  ).toBe(rehearseAdmission(input, rehearsalPolicy).identity);
});

test("only the contiguous eligible stack prefix is proposed", () => {
  const lower = admissionObservation();
  const upper = admissionObservation(
    13,
    "c".repeat(40),
    HEAD,
    "upper",
    "lower"
  );
  expect(
    rehearseAdmission(rehearsal([lower, upper]), rehearsalPolicy).eligiblePrefix
  ).toEqual([12, 13]);
  rawStatus(upper).state = "failure";
  const result = rehearseAdmission(rehearsal([lower, upper]), rehearsalPolicy);
  expect(result.eligiblePrefix).toEqual([12]);
  expect(result.layers[1]?.reasons).toContain("checks-failed");
  rawStatus(lower).state = "failure";
  expect(
    rehearseAdmission(
      rehearsal([
        lower,
        admissionObservation(13, "c".repeat(40), HEAD, "upper", "lower"),
      ]),
      rehearsalPolicy
    ).eligiblePrefix
  ).toEqual([]);
});

const mutations: [string, (o: AdmissionObservation) => void][] = [
  [
    "draft with a lagging commit association",
    (o) => {
      rawPull(o).draft = true;
    },
  ],
  [
    "same-head hold with a lagging commit association",
    (o) => {
      rawPull(o).labels = [{ id: 5, name: "forge:hold" }];
    },
  ],
  [
    "missing review",
    (o) => {
      o.review = null;
    },
  ],
  [
    "missing threads",
    (o) => {
      o.threads = null;
    },
  ],
  [
    "stale review base",
    (o) => {
      if (o.review) {
        o.review.base = "d".repeat(40);
      }
    },
  ],
  [
    "inherited review",
    (o) => {
      if (o.review) {
        o.review.independent = false;
      }
    },
  ],
  [
    "untrusted status publisher",
    (o) => {
      rawStatus(o).creator = { id: 999 };
    },
  ],
  [
    "untrusted check App",
    (o) => {
      rawCheck(o).app = { id: 999 };
    },
  ],
  [
    "old signed check",
    (o) => {
      rawCheck(o).completed_at = "2026-12-09T17:58:00Z";
    },
  ],
  [
    "signed check for a different build",
    (o) => {
      rawCheck(o).details_url = "https://example.invalid/build/0";
    },
  ],
  [
    "base not included by the head",
    (o) => {
      o.mergeBase = "d".repeat(40);
    },
  ],
  [
    "native review objection",
    (o) => {
      threadPull(o).reviewDecision = "CHANGES_REQUESTED";
    },
  ],
  [
    "thread capture for another subject",
    (o) => {
      threadPull(o).number = 999;
    },
  ],
  [
    "unresolved thread",
    (o) => {
      threadPull(o).reviewThreads = {
        nodes: [threadResponse()],
        pageInfo: { endCursor: null, hasNextPage: false },
      };
    },
  ],
  [
    "incomplete threads",
    (o) => {
      threadPull(o).reviewThreads = {
        nodes: [],
        pageInfo: { endCursor: "next", hasNextPage: true },
      };
    },
  ],
];
test.each(mutations)(
  "%s never becomes an eligible empty-finding observation",
  (_name, mutate) => {
    const observation = admissionObservation();
    mutate(observation);
    expect(
      rehearseAdmission(rehearsal([observation]), rehearsalPolicy)
        .eligiblePrefix
    ).toEqual([]);
  }
);

test("head/base movement and same-head state changes invalidate the window", () => {
  for (const after of [
    admissionObservation(12, "d".repeat(40)),
    admissionObservation(12, HEAD, "d".repeat(40)),
  ]) {
    const input = rehearsal();
    const [subject] = input.subjects;
    if (!subject) {
      throw new Error("fixture");
    }
    subject.after = after;
    expect(
      rehearseAdmission(input, rehearsalPolicy).layers[0]?.reasons
    ).toContain("observations-changed");
  }
  const input = rehearsal();
  const [subject] = input.subjects;
  if (!subject) {
    throw new Error("fixture");
  }
  rawPull(subject.after).labels = [{ id: 5, name: "forge:hold" }];
  expect(rehearseAdmission(input, rehearsalPolicy).eligiblePrefix).toEqual([]);
});

test("lost responses and green candidates never imply confirmed landing or a second request", () => {
  const input = rehearsal();
  input.progress = "response-uncertain";
  expect(rehearseAdmission(input, rehearsalPolicy).disposition).toBe(
    "reconcile-response"
  );
  for (const progress of ["candidate-pending", "candidate-passed"] as const) {
    input.progress = progress;
    const result = rehearseAdmission(input, rehearsalPolicy);
    expect(result.disposition).toBe("await-confirmed-merge");
    expect(result.eligiblePrefix).toEqual([]);
    expect(result.landingConfirmed).toBe(false);
  }
  input.delivery = { base: BASE, head: "d".repeat(40), id: "late-candidate" };
  expect(rehearseAdmission(input, rehearsalPolicy).reasons).toContain(
    "stale-delivery"
  );
});

test("operator pause withholds proposals; recovery recomputes fresh observations", () => {
  const input = rehearsal();
  input.paused = true;
  expect(rehearseAdmission(input, rehearsalPolicy).disposition).toBe("paused");
  expect(rehearseAdmission(input, rehearsalPolicy).eligiblePrefix).toEqual([]);
  const recovered = rehearsal();
  for (const s of recovered.subjects) {
    s.before.observedAt = "2026-12-09T18:01:00Z";
    s.after.observedAt = "2026-12-09T18:01:01Z";
    if (s.before.threads) {
      s.before.threads.observedAt = s.before.observedAt;
    }
    if (s.after.threads) {
      s.after.threads.observedAt = s.after.observedAt;
    }
  }
  expect(rehearseAdmission(recovered, rehearsalPolicy).eligiblePrefix).toEqual([
    12,
  ]);
  expect(rehearseAdmission(recovered, rehearsalPolicy).identity).not.toBe(
    rehearseAdmission(input, rehearsalPolicy).identity
  );
});

test("a newer malformed or failing App result cannot fall back to an older green check", () => {
  for (const override of [
    { conclusion: "failure" },
    { external_id: "wrong" },
    { id: "unknown" },
  ]) {
    const observation = admissionObservation();
    const newer = { ...rawCheck(observation), id: 902, ...override };
    (observation.checkRuns as unknown[]).push(newer);
    expect(
      rehearseAdmission(rehearsal([observation]), rehearsalPolicy)
        .eligiblePrefix
    ).toEqual([]);
  }
});

test("brokered captures bracket the run and retain explicit age diagnostics", () => {
  const input = rehearsal();
  const [subject] = input.subjects;
  if (!subject || !subject.before.threads || !subject.after.threads) {
    throw new Error("fixture");
  }
  subject.before.threads.observedAt = "2026-12-09T17:59:59Z";
  subject.after.threads.observedAt = "2026-12-09T18:00:01Z";
  const decision = rehearseAdmission(input, rehearsalPolicy);
  expect(decision.eligiblePrefix).toEqual([12]);
  expect(decision.layers[0]?.threadCapture.beforeAgeMs).toBe(1000);
  expect(decision.layers[0]?.threadCapture.afterDelayMs).toBe(1000);
  subject.after.threads.observedAt = "2026-12-09T17:59:59Z";
  expect(rehearseAdmission(input, rehearsalPolicy).eligiblePrefix).toEqual([]);
});

test("a malformed newer trusted status cannot disappear behind older green evidence", () => {
  const observation = admissionObservation();
  (observation.statuses as unknown[]).unshift({
    ...rawStatus(observation),
    created_at: "2026-12-09T18:00:00Z",
    state: undefined,
  });
  const result = rehearseAdmission(rehearsal([observation]), rehearsalPolicy);
  expect(result.eligiblePrefix).toEqual([]);
  expect(result.layers[0]?.reasons).toContain("admission-statuses-malformed");
});

test("same-head peers need explicit draft and complete label observations", () => {
  for (const fields of [
    { draft: undefined },
    { labels: undefined },
    { draft: 0, labels: [] },
  ]) {
    const observation = admissionObservation();
    (observation.headPullRequests as unknown[]).push({
      ...rawPull(observation),
      number: 99,
      ...fields,
    });
    const result = rehearseAdmission(rehearsal([observation]), rehearsalPolicy);
    expect(result.eligiblePrefix).toEqual([]);
    expect(result.layers[0]?.reasons).toContain("admission-peers-malformed");
  }
});

test.each([undefined, null, 0])(
  "unknown operator pause %p never becomes unpaused",
  (paused) => {
    const input = {
      ...rehearsal(),
      paused,
    } as unknown as AdmissionRehearsalInput;
    const result = rehearseAdmission(input, rehearsalPolicy);
    expect(result.eligiblePrefix).toEqual([]);
    expect(result.reasons).toContain("operator-state-unavailable");
  }
);
