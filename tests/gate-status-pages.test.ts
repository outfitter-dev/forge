import { expect, test } from "bun:test";

import { readCommitStatuses } from "../src/gate-service/github-app.ts";
import { isRecord } from "../src/github-response.ts";
import {
  candidateJob,
  CANDIDATE,
  coordinatorFixture,
  HEAD,
  holdJob,
  REPOSITORY,
} from "./gate-coordinator-fixture.ts";

const writesFor = (posted: Record<string, unknown>[], sha: string) =>
  posted.filter((check) => check.head_sha === sha);
const INCOMPLETE = "the commit's statuses could not be read completely";

test.each([99, 100, 250])(
  "a hold is published when %i newer statuses precede Buildkite's",
  async (foreign) => {
    const fx = await coordinatorFixture();
    fx.control.queuePresent = false;
    await fx.deliver({ options: {}, sha: HEAD, source: "fixture:ordinary" });
    expect(writesFor(fx.posted, HEAD).at(-1)).toMatchObject({
      conclusion: "success",
    });
    fx.control.foreignStatuses.set(HEAD, foreign);
    fx.control.held = true;
    const response = await fx.send("pull_request", {
      action: "labeled",
      pull_request: { head: { sha: HEAD }, number: 12 },
    });
    expect(response.status).toBe(202);
    await Promise.all(fx.waiting);
    expect(writesFor(fx.posted, HEAD).at(-1)).toMatchObject({
      conclusion: "failure",
      output: { title: "Blocked: the pull request is on hold" },
    });
  }
);

test("a commit with more statuses than the gate reads is blocked, never left passing", async () => {
  const fx = await coordinatorFixture();
  fx.control.queuePresent = false;
  await fx.deliver({ options: {}, sha: HEAD, source: "fixture:ordinary" });
  fx.control.foreignStatuses.set(HEAD, 1000);
  const before = fx.posted.length;
  await fx.deliver({ ...holdJob(), source: "github:check_run.rerequested" });
  expect(fx.posted.length).toBeGreaterThan(before);
  expect(writesFor(fx.posted, HEAD).at(-1)).toMatchObject({
    conclusion: "failure",
    output: { title: `Blocked: ${INCOMPLETE}` },
  });
  // The condition does not change by itself, so nothing is polled.
  expect(fx.store.read()?.work).toEqual({});
  expect(fx.alarmAt()).toBeNull();

  fx.control.held = true;
  await fx.deliver(holdJob());
  expect(writesFor(fx.posted, HEAD).at(-1)).toMatchObject({
    conclusion: "failure",
    output: {
      title: `Blocked: the pull request is on hold, ${INCOMPLETE}`,
    },
  });
});

test("a first evaluation with an incomplete status list publishes a blocking check", async () => {
  const fx = await coordinatorFixture();
  fx.control.queuePresent = false;
  fx.control.foreignStatuses.set(HEAD, 1000);
  await fx.deliver({ options: {}, sha: HEAD, source: "fixture:ordinary" });
  expect(fx.posted).toHaveLength(1);
  expect(fx.posted[0]).toMatchObject({
    conclusion: "failure",
    output: { title: `Blocked: ${INCOMPLETE}` },
  });
});

test("an incomplete status list blocks during a queue outage as well", async () => {
  const fx = await coordinatorFixture();
  fx.control.queuePresent = false;
  await fx.deliver({ options: {}, sha: HEAD, source: "fixture:ordinary" });
  fx.control.queueAvailable = false;
  fx.control.foreignStatuses.set(HEAD, 1000);
  await fx.deliver(holdJob());
  expect(writesFor(fx.posted, HEAD).at(-1)).toMatchObject({
    conclusion: "failure",
    output: { title: `Blocked: ${INCOMPLETE}` },
  });
});

test("a candidate cannot pass on an incomplete status list of its pull request head", async () => {
  const fx = await coordinatorFixture();
  fx.control.foreignStatuses.set(HEAD, 1000);
  await fx.deliver(candidateJob());
  expect(writesFor(fx.posted, CANDIDATE).at(-1)).toMatchObject({
    conclusion: "failure",
  });
  expect(
    fx.posted.some(
      (check) => check.head_sha === CANDIDATE && check.conclusion === "success"
    )
  ).toBe(false);
});

test("a stored candidate pass is replaced when its own status list becomes incomplete", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  expect(writesFor(fx.posted, CANDIDATE).at(-1)).toMatchObject({
    conclusion: "success",
  });
  fx.control.foreignStatuses.set(CANDIDATE, 1000);
  await fx.deliver(candidateJob());
  expect(writesFor(fx.posted, CANDIDATE).at(-1)).toMatchObject({
    conclusion: "failure",
  });
  expect(fx.alarmAt()).toBeNull();
});

test("a merged candidate is not confirmed as landed on an incomplete status list", async () => {
  const fx = await coordinatorFixture();
  await fx.deliver(candidateJob());
  fx.control.merged = true;
  fx.control.closed = true;
  fx.control.mergeSha = CANDIDATE;
  fx.control.mergeAt = "2026-12-07T19:59:59Z";
  fx.control.mainSha = CANDIDATE;
  fx.control.queuePresent = false;
  fx.control.queueRulePresent = true;
  fx.control.foreignStatuses.set(HEAD, 1000);
  const before = fx.posted.length;
  await fx.deliver({ ...candidateJob(), options: { refreshAll: true } });
  expect(
    fx.posted
      .slice(before)
      .some(
        (check) =>
          check.head_sha === CANDIDATE && check.conclusion === "success"
      )
  ).toBe(false);
});

test("a pull request list that cannot be followed to its end blocks the commit", async () => {
  const fx = await coordinatorFixture();
  fx.control.queuePresent = false;
  await fx.deliver({ options: {}, sha: HEAD, source: "fixture:ordinary" });
  fx.control.pullsLink = "unreadable";
  await fx.deliver(holdJob());
  expect(writesFor(fx.posted, HEAD).at(-1)).toMatchObject({
    conclusion: "failure",
    output: {
      title: "Blocked: the commit's pull requests could not be read completely",
    },
  });
});

test("an incomplete pull request list cannot show that a commit is no pull request head", async () => {
  const fx = await coordinatorFixture();
  fx.control.queuePresent = false;
  fx.control.closed = true;
  fx.control.pullsLink = "unreadable";
  await fx.deliver({ options: {}, sha: HEAD, source: "fixture:ordinary" });
  expect(fx.posted).toHaveLength(0);
  expect(fx.store.read()?.work[HEAD]).toBeDefined();
  expect(fx.alarmAt()).not.toBeNull();
});

test("the blocking check says why an incomplete status list cannot pass", async () => {
  const fx = await coordinatorFixture();
  fx.control.queuePresent = false;
  fx.control.foreignStatuses.set(HEAD, 1000);
  await fx.deliver({ options: {}, sha: HEAD, source: "fixture:ordinary" });
  const output = fx.posted[0]?.output;
  const summary = isRecord(output) ? String(output.summary) : "";
  expect(summary).toContain("was among the statuses read");
  expect(summary).toContain("push a new commit");
  expect(summary).not.toContain("reported");
  expect(fx.posted[0]).not.toHaveProperty("details_url");
});

const page = (count: number, link?: string) =>
  Response.json(
    Array.from({ length: count }, () => ({})),
    link === undefined ? {} : { headers: { link } }
  );
const statusesUrl = `https://api.github.com/repos/${REPOSITORY}/commits/${HEAD}/statuses?per_page=100`;

test("status pages are followed to the end, and an unreadable page link is incomplete", async () => {
  const requested: string[] = [];
  const pages = (responses: (() => Response)[]) => (input: string) => {
    requested.push(input);
    const next = responses.shift();
    return Promise.resolve(next === undefined ? page(0) : next());
  };
  const read = (responses: (() => Response)[]) =>
    readCommitStatuses(pages(responses), "token", REPOSITORY, HEAD);

  const whole = await read([
    () => page(100, `<${statusesUrl}&page=2>; rel="next"`),
    () => page(3),
  ]);
  expect(whole.complete).toBe(true);
  expect(whole.items).toHaveLength(103);
  expect(requested).toEqual([statusesUrl, `${statusesUrl}&page=2`]);

  // A full page without a link needs another read to prove the end.
  const unlinked = await read([() => page(100), () => page(0)]);
  expect(unlinked).toMatchObject({ complete: true });
  expect(unlinked.items).toHaveLength(100);

  for (const link of [
    "garbage",
    `<${statusesUrl}&page=7>; rel="next"`,
    `<${statusesUrl}&page=2>; rel="next", <${statusesUrl}&page=2>; rel="next"`,
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- Each case is one independent read.
    expect(await read([() => page(100, link)])).toMatchObject({
      complete: false,
    });
  }
  expect(await read([() => Response.json({ not: "a list" })])).toMatchObject({
    complete: false,
  });
  expect(
    read([
      () => page(100, `<${statusesUrl}&page=2>; rel="next"`),
      () => new Response("unavailable", { status: 503 }),
    ])
  ).rejects.toThrow("commit statuses read");
});
