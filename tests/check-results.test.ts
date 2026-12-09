import { expect, test } from "bun:test";

import { digest } from "../src/check-config.ts";
import type { CheckResultObservation } from "../src/check-result-types.ts";
import { aggregateCheckResults } from "../src/check-results.ts";
import {
  changeReceipt,
  checkResultsFixture,
  uuid,
} from "./check-results-fixture.ts";

const first = (observations: readonly CheckResultObservation[]) => {
  const [value] = observations;
  if (value === undefined) {
    throw new Error("Missing fixture result");
  }
  return value;
};

test("all required IDs need passing current authenticated jobs and protected receipts", () => {
  const verdict = aggregateCheckResults(checkResultsFixture());
  expect(verdict.conclusion).toBe("success");
  expect(verdict.checks.map((check) => [check.checkId, check.state])).toEqual([
    ["test", "passed"],
    ["typecheck", "passed"],
  ]);
});

test("completion order and publication retries preserve the same verdict identity", () => {
  const input = checkResultsFixture();
  const verdict = aggregateCheckResults(input);
  expect(aggregateCheckResults(input)).toEqual(verdict);
  expect(
    aggregateCheckResults({
      ...input,
      observations: input.observations.toReversed(),
    })
  ).toEqual(verdict);
});

test("an overall green build cannot fill a missing required result", () => {
  const input = checkResultsFixture();
  const verdict = aggregateCheckResults({
    ...input,
    observations: input.observations.slice(1),
  });
  expect(verdict.conclusion).toBe("failure");
  expect(verdict.checks[0]?.reasons).toEqual(["result-missing"]);
  expect(verdict.checks[1]?.state).toBe("passed");
});

test("duplicate current result IDs are blocked without choosing a winner", () => {
  const input = checkResultsFixture();
  const verdict = aggregateCheckResults({
    ...input,
    observations: [...input.observations, first(input.observations)],
  });
  expect(verdict.checks[0]?.reasons).toEqual(["result-duplicate"]);
  expect(verdict.conclusion).toBe("failure");
});

test("one provider execution cannot fill two required IDs", () => {
  const input = checkResultsFixture();
  const [one, two] = input.attempts;
  if (!one || !two) {
    throw new Error("Missing attempts");
  }
  two.provider.jobId = one.provider.jobId;
  expect(aggregateCheckResults(input).reasons).toEqual([
    "attempt-identity-reused",
  ]);
});

test("a pending retry supersedes an earlier pass on the same SHA", () => {
  const input = checkResultsFixture();
  const [prior] = input.attempts;
  if (!prior) {
    throw new Error("Missing attempt");
  }
  prior.state = "superseded";
  const retry = {
    ...prior,
    attemptId: uuid(100),
    provider: { ...prior.provider, jobId: uuid(100) },
    state: "current" as const,
  };
  const { job } = first(input.observations);
  if (!job) {
    throw new Error("Missing job");
  }
  const pending = {
    ...first(input.observations),
    attemptId: retry.attemptId,
    capture: null,
    job: {
      ...job,
      ...retry.provider,
      exitStatus: null,
      state: "running",
    },
    receiptBytes: null,
  };
  const verdict = aggregateCheckResults({
    ...input,
    attempts: [...input.attempts, retry],
    observations: [...input.observations, pending],
  });
  expect(verdict.conclusion).toBe("pending");
  expect(verdict.checks[0]?.state).toBe("pending");
  expect(verdict.excluded).toEqual([
    {
      attemptId: prior.attemptId,
      checkId: "test",
      reason: "attempt-superseded",
    },
  ]);
});

test.each(["failed", "canceled", "running"])(
  "provider %s retains every check's independent result",
  (state) => {
    const input = checkResultsFixture();
    const observation = first(input.observations);
    if (!observation.job) {
      throw new Error("Missing job");
    }
    observation.job.state = state;
    observation.job.exitStatus = state === "failed" ? 1 : null;
    expect(
      aggregateCheckResults(input).checks.map((check) => check.state)
    ).toEqual([state === "running" ? "pending" : state, "passed"]);
  }
);

test.each([
  "planIdentity",
  "requirementsDigest",
  "routeId",
  "runnerRevision",
  "provenanceDigest",
  "isolationDigest",
  "toolchainProfileDigest",
] as const)("wrong capture %s cannot pass", (field) => {
  const input = checkResultsFixture();
  const { capture } = first(input.observations);
  if (!capture) {
    throw new Error("Missing capture");
  }
  capture[field] = "f".repeat(field === "runnerRevision" ? 40 : 64);
  expect(aggregateCheckResults(input).checks[0]?.state).toBe("blocked");
});

test.each([
  "jobId",
  "queueId",
  "stepKey",
  "buildSource",
  "launcherDigest",
  "type",
  "commit",
  "repository",
  "producerIdentity",
] as const)("wrong provider %s cannot pass", (field) => {
  const input = checkResultsFixture();
  const { job } = first(input.observations);
  if (!job) {
    throw new Error("Missing job");
  }
  Object.assign(job, { [field]: "wrong" });
  expect(aggregateCheckResults(input).checks[0]?.state).toBe("blocked");
});

test.each([
  "native-arch",
  "process-arch",
  "bun",
  "replayed-receipt",
  "changed-source",
  "changed-config",
  "unrecorded",
  "incomplete",
])("%s evidence stays nonpassing", (change) => {
  const input = checkResultsFixture();
  const observation = first(input.observations);
  if (!observation.capture) {
    throw new Error("Missing capture");
  }
  if (change === "native-arch") {
    observation.capture.native.arch = "arm64";
  }
  if (change === "process-arch") {
    observation.capture.runtime.arch = "arm64";
  }
  if (change === "bun") {
    observation.capture.runtime.bun = "1.4.5";
  }
  if (change === "replayed-receipt") {
    observation.capture.execution.startedAt = "2026-12-09T16:00:04.000Z";
  }
  changeReceipt(observation, (receipt) => {
    if (change === "changed-source" && receipt.sourceAfter) {
      receipt.sourceAfter.tree = "f".repeat(40);
    }
    if (change === "changed-config") {
      receipt.configAfter = "f".repeat(64);
    }
    if (change === "unrecorded") {
      receipt.recording.state = "failed";
    }
    if (change === "incomplete") {
      receipt.completion = "unknown";
    }
  });
  expect(aggregateCheckResults(input).conclusion).toBe("failure");
});

test("a local receipt alone supplies no passing provider or capture provenance", () => {
  const input = checkResultsFixture();
  first(input.observations).job = null;
  first(input.observations).capture = null;
  expect(aggregateCheckResults(input).conclusion).toBe("failure");
});

test("policy change and unavailable plans remain nonpassing", () => {
  const input = checkResultsFixture();
  expect(
    aggregateCheckResults({
      ...input,
      admission: { ...input.admission, status: "policy-change-needed" },
    }).conclusion
  ).toBe("failure");
  expect(
    aggregateCheckResults({
      ...input,
      admission: { ...input.admission, status: "unavailable" },
    }).conclusion
  ).toBe("failure");
});

test("late superseded success never fills a missing current attempt", () => {
  const input = checkResultsFixture();
  const [prior] = input.attempts;
  if (!prior) {
    throw new Error("Missing attempt");
  }
  prior.state = "superseded";
  const retry = {
    ...prior,
    attemptId: uuid(200),
    provider: { ...prior.provider, jobId: uuid(200) },
    state: "current" as const,
  };
  const verdict = aggregateCheckResults({
    ...input,
    attempts: [...input.attempts, retry],
  });
  expect(verdict.conclusion).toBe("failure");
  expect(verdict.checks[0]?.reasons).toEqual(["result-missing"]);
});

test.each(["head", "base"] as const)(
  "old receipt source %s cannot qualify a current job",
  (field) => {
    const input = checkResultsFixture();
    changeReceipt(first(input.observations), (receipt) => {
      if (receipt.sourceBefore) {
        receipt.sourceBefore[field] = "f".repeat(40);
      }
      if (receipt.sourceAfter) {
        receipt.sourceAfter[field] = "f".repeat(40);
      }
    });
    expect(aggregateCheckResults(input).checks[0]?.reasons).toEqual([
      "receipt-subject-mismatch",
    ]);
  }
);

test.each(["missing", "malformed", "digest"])(
  "%s receipt stays blocked with a green job",
  (change) => {
    const input = checkResultsFixture();
    const observation = first(input.observations);
    if (change === "missing") {
      observation.receiptBytes = null;
    }
    if (change === "malformed") {
      observation.receiptBytes = new TextEncoder().encode("null");
      if (observation.capture) {
        observation.capture.receiptSha256 = digest(observation.receiptBytes);
      }
    }
    if (change === "digest" && observation.capture) {
      observation.capture.receiptSha256 = "0".repeat(64);
    }
    expect(aggregateCheckResults(input).conclusion).toBe("failure");
  }
);

test.each(["retried", "retriedInJobId", "softFailed"] as const)(
  "provider %s cannot conceal an ineligible attempt",
  (field) => {
    const input = checkResultsFixture();
    const { job } = first(input.observations);
    if (!job) {
      throw new Error("Missing job");
    }
    Object.assign(job, {
      [field]: field === "retriedInJobId" ? uuid(200) : true,
    });
    expect(aggregateCheckResults(input).checks[0]?.reasons).toEqual([
      "job-ineligible",
    ]);
  }
);

test("a mutated frozen plan cannot reuse its earlier identity", () => {
  const input = checkResultsFixture();
  const plan = { ...input.admission.plan, base: "f".repeat(40) };
  expect(
    aggregateCheckResults({ ...input, admission: { ...input.admission, plan } })
      .reasons
  ).toContain("plan-invalid");
});

test("a valid later capture window rejects a same-SHA earlier receipt", () => {
  const input = checkResultsFixture();
  const { capture } = first(input.observations);
  if (!capture) {
    throw new Error("Missing capture");
  }
  capture.execution.startedAt = "2026-12-09T16:00:04.000Z";
  capture.execution.finishedAt = "2026-12-09T16:00:08.000Z";
  expect(aggregateCheckResults(input).checks[0]?.reasons).toEqual([
    "receipt-execution-stale",
  ]);
});

test("two current attempts for one check block without selecting the last result", () => {
  const input = checkResultsFixture();
  const [attempt] = input.attempts;
  if (!attempt) {
    throw new Error("Missing attempt");
  }
  const duplicate = {
    ...attempt,
    attemptId: uuid(300),
    provider: { ...attempt.provider, jobId: uuid(300) },
  };
  expect(
    aggregateCheckResults({
      ...input,
      attempts: [...input.attempts, duplicate],
    }).checks[0]?.reasons
  ).toEqual(["attempt-duplicate"]);
});

test("evaluation leaves the caller's admitted inputs unchanged", () => {
  const input = checkResultsFixture();
  const before = structuredClone(input);
  aggregateCheckResults(input);
  expect(input).toEqual(before);
});

test("native provider facts must match the protected capture and required architecture", () => {
  const input = checkResultsFixture();
  const { job } = first(input.observations);
  if (!job) {
    throw new Error("Missing job");
  }
  job.native.arch = "arm64";
  expect(aggregateCheckResults(input).checks[0]?.reasons).toEqual([
    "provider-capability-mismatch",
  ]);
});

test("a successful verdict identity binds the exact protected receipt evidence", () => {
  const input = checkResultsFixture();
  const before = aggregateCheckResults(input);
  changeReceipt(first(input.observations), (receipt) => {
    receipt.receiptId = uuid(400);
  });
  const after = aggregateCheckResults(input);
  expect(after.conclusion).toBe("success");
  expect(after.identity).not.toBe(before.identity);
  expect(after.checks[0]?.evidenceIdentity).not.toBe(
    before.checks[0]?.evidenceIdentity
  );
});
