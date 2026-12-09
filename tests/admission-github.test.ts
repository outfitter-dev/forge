import { expect, test } from "bun:test";

import { rehearseAdmission } from "../src/admission-rehearsal.ts";
import { admissionGitHubRequest } from "../src/authenticated-admission-observation.ts";
import { FORGE_ADMISSION_POLICY } from "../src/forge-admission-policy.ts";
import { admissionGitHubFixture as fixture } from "./admission-github-fixtures.ts";
import { BASE, HEAD } from "./github-fixtures.ts";

test("authenticated observations collect complete live threads and refresh protected review twice", async () => {
  const fx = fixture();
  const input = await fx.client().observe();
  expect(fx.reviews()).toBe(2);
  expect(fx.mutations()).toBe(0);
  expect(input.subjects[0]?.before.source.access).toBe(
    "brokered-read-with-writer-grants"
  );
  expect(input.subjects[0]?.after.threads?.access).toBe(
    "brokered-read-with-writer-grants"
  );
  expect(
    rehearseAdmission(input, FORGE_ADMISSION_POLICY).eligiblePrefix
  ).toEqual([12]);
});

test("disabled transport refuses admission before accessing GitHub", async () => {
  const fx = fixture();
  await expect(
    fx.client().enqueue({
      beforeSend: () => Promise.resolve(),
      expectedBase: BASE,
      expectedHeadOid: HEAD,
      pullRequest: 12,
      requestId: "trial",
    })
  ).rejects.toThrow("admission-mutation-disabled-or-out-of-scope");
  expect(fx.requests).toHaveLength(0);
});

test("readback distinguishes queue off, strict limits, wrong App and queued state", async () => {
  const fx = fixture();
  const off = await fx.client().readQueue();
  expect(off.admissionRulesSatisfied).toBe(false);
  fx.setQueue(true);
  const ready = await fx.client().readQueue();
  expect(ready.admissionRulesSatisfied).toBe(true);
  fx.setLimits(2, 1);
  const multi = await fx.client().readQueue();
  expect(multi.admissionRulesSatisfied).toBe(false);
  fx.setLimits(1, 1);
  fx.setApp(123);
  const wrongApp = await fx.client().readQueue();
  expect(wrongApp.admissionRulesSatisfied).toBe(false);
  fx.setApp(6_101_844);
  fx.queue();
  const queued = await fx.client().readQueue();
  expect(queued.queued).toBe(true);
  fx.setIncomplete();
  await expect(fx.client().readQueue()).rejects.toThrow(
    "admission-list-incomplete"
  );
});

test("terminal readback binds authoritative checks to the actual merged SHA", async () => {
  const fx = fixture();
  fx.setMerged();
  const read = await fx.client().readQueue();
  expect(read).toMatchObject({
    mergeCommit: BASE,
    merged: true,
    terminalChecks: "passed",
  });
  fx.setTerminal("failure");
  const failed = await fx.client().readQueue();
  expect(failed.terminalChecks).toBe("failed");
});

test("enqueue is limited to the named head and base with no queue jump", async () => {
  const fx = fixture();
  fx.setQueue(true);
  const request = {
    beforeSend: () => Promise.resolve(),
    expectedBase: BASE,
    expectedHeadOid: HEAD,
    pullRequest: 12,
    requestId: "trial",
  };
  await expect(
    fx.client(true).enqueue({ ...request, pullRequest: 13 })
  ).rejects.toThrow("admission-mutation-disabled-or-out-of-scope");
  await expect(
    fx.client(true).enqueue({ ...request, expectedBase: HEAD })
  ).rejects.toThrow("admission-subject-changed");
  fx.setHeld();
  await expect(fx.client(true).enqueue(request)).rejects.toThrow(
    "admission-subject-changed"
  );
  expect(fx.mutations()).toBe(0);
  const success = fixture();
  success.setQueue(true);
  const accepted = await success.client(true).enqueue(request);
  expect(accepted).toEqual({ queueEntryId: "queued-12", requestId: "trial" });
  expect(success.mutations()).toBe(1);
  const mutation = success.requests.find((call) =>
    String(call.init.body).includes("mutation ForgeAdmit")
  );
  expect(JSON.parse(String(mutation?.init.body)).variables.input).toEqual({
    clientMutationId: "trial",
    expectedHeadOid: HEAD,
    jump: false,
    pullRequestId: "PR_12",
  });
});

test("lost mutation responses return a fixed failure without leaking transport details", async () => {
  const fx = fixture();
  fx.setQueue(true);
  fx.loseMutationResponse();
  await expect(
    fx.client(true).enqueue({
      beforeSend: () => Promise.resolve(),
      expectedBase: BASE,
      expectedHeadOid: HEAD,
      pullRequest: 12,
      requestId: "trial",
    })
  ).rejects.toThrow(/^admission-request-failed$/u);
  expect(fx.mutations()).toBe(1);
});

test("authenticated request refuses out-of-scope hosts before sending the token", async () => {
  let calls = 0;
  const request = admissionGitHubRequest("fixture-secret", () => {
    calls += 1;
    return Promise.resolve(Response.json({}));
  });
  await expect(
    request("https://example.invalid/graphql", { method: "POST" })
  ).rejects.toThrow("admission-request-out-of-scope");
  await expect(
    request(
      "https://api.github.com/repos/outfitter-dev/forge/../../another/pulls/12",
      { method: "GET" }
    )
  ).rejects.toThrow("admission-request-out-of-scope");
  expect(calls).toBe(0);
});

test("final transport guard rechecks operator authority after network reads", async () => {
  const fx = fixture();
  fx.setQueue(true);
  await expect(
    fx.client(true).enqueue({
      beforeSend: () => {
        throw new Error("operator-paused");
      },
      expectedBase: BASE,
      expectedHeadOid: HEAD,
      pullRequest: 12,
      requestId: "trial",
    })
  ).rejects.toThrow("operator-paused");
  expect(fx.requests.length).toBeGreaterThan(0);
  expect(fx.mutations()).toBe(0);
});

test("rules drift prevents transport mutation", async () => {
  const fx = fixture();
  fx.setQueue(true);
  fx.setStrict(false);
  const request = {
    beforeSend: () => Promise.resolve(),
    expectedBase: BASE,
    expectedHeadOid: HEAD,
    pullRequest: 12,
    requestId: "trial",
  };
  await expect(fx.client(true).enqueue(request)).rejects.toThrow(
    "admission-rules-changed"
  );
  fx.setStrict(true);
  fx.setThreadRule(false);
  await expect(fx.client(true).enqueue(request)).rejects.toThrow(
    "admission-rules-changed"
  );
  expect(fx.mutations()).toBe(0);
});

test("unavailable protected review or incomplete authenticated threads withholds eligibility", async () => {
  const missingReview = fixture();
  missingReview.setReviewUnavailable();
  const missingInput = await missingReview.client().observe();
  expect(
    rehearseAdmission(missingInput, FORGE_ADMISSION_POLICY).eligiblePrefix
  ).toEqual([]);
  const missingThreads = fixture();
  missingThreads.setThreadsIncomplete();
  const incompleteInput = await missingThreads.client().observe();
  expect(
    rehearseAdmission(incompleteInput, FORGE_ADMISSION_POLICY).eligiblePrefix
  ).toEqual([]);
});

test("closed subject and another queued PR withhold the bounded mutation", async () => {
  const closed = fixture();
  closed.setQueue(true);
  closed.setClosed();
  const request = {
    beforeSend: () => Promise.resolve(),
    expectedBase: BASE,
    expectedHeadOid: HEAD,
    pullRequest: 12,
    requestId: "trial",
  };
  await expect(closed.client(true).enqueue(request)).rejects.toThrow(
    "admission-subject-changed"
  );
  const occupied = fixture();
  occupied.setQueue(true);
  occupied.queueOther();
  await expect(occupied.client(true).enqueue(request)).rejects.toThrow(
    "admission-subject-changed"
  );
  expect(closed.mutations() + occupied.mutations()).toBe(0);
});

test("readback retains only the named queue entry candidate and allows a forming group", async () => {
  const fx = fixture();
  fx.setQueue(true);
  fx.queue();
  fx.setCandidate("c".repeat(40));
  const formed = await fx.client().readQueue();
  expect(formed).toMatchObject({
    candidateHead: "c".repeat(40),
    queueEntryId: "queued-12",
  });
  fx.setCandidate(null);
  const forming = await fx.client().readQueue();
  expect(forming.candidateHead).toBeNull();
  fx.setCandidate("invalid");
  await expect(fx.client().readQueue()).rejects.toThrow("queue.headCommit.oid");
});

test("malformed own queue entry cannot match an absent native entry", async () => {
  const fx = fixture();
  fx.setQueue(true);
  fx.setMalformedOwnEntry();
  await expect(fx.client().readQueue()).rejects.toThrow(
    "admission-queue-inconsistent"
  );
});

test("candidate base readback distinguishes forming, matching and changed-base groups", async () => {
  const fx = fixture();
  fx.setQueue(true);
  fx.queue();
  const matching = await fx.client().readQueue();
  expect(matching.candidateBase).toBe(BASE);
  fx.setCandidateBase(null);
  const forming = await fx.client().readQueue();
  expect(forming.candidateBase).toBeNull();
  fx.setCandidateBase("e".repeat(40));
  const changed = await fx.client().readQueue();
  expect(changed.candidateBase).toBe("e".repeat(40));
  fx.setCandidateBase("malformed");
  await expect(fx.client().readQueue()).rejects.toThrow("queue.baseCommit.oid");
});

test("known preflight rejection occurs before the durable-send callback", async () => {
  const fx = fixture();
  fx.setQueue(true);
  fx.setHeld();
  let durableSendCalls = 0;
  const request = {
    beforeSend: () => {
      durableSendCalls += 1;
      return Promise.resolve();
    },
    expectedBase: BASE,
    expectedHeadOid: HEAD,
    pullRequest: 12,
    requestId: "trial",
  };
  await expect(fx.client(true).enqueue(request)).rejects.toThrow(
    "admission-subject-changed"
  );
  expect(durableSendCalls).toBe(0);
  expect(fx.mutations()).toBe(0);
  const ready = fixture();
  ready.setQueue(true);
  await ready.client(true).enqueue({
    ...request,
    beforeSend: () => {
      expect(ready.mutations()).toBe(0);
      expect(ready.requests.at(-1)?.url).toContain("/rules/branches/main");
      durableSendCalls += 1;
      return Promise.resolve();
    },
  });
  expect(durableSendCalls).toBe(1);
  expect(ready.mutations()).toBe(1);
});
