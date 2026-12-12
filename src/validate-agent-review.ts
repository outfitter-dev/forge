import type {
  AgentReviewPolicy,
  ReviewFindingLedger,
} from "./evidence-types.ts";
import {
  array,
  choice,
  count,
  digest,
  invalid,
  object,
  producer,
  provenance,
  subject,
  text,
} from "./evidence-validation-primitives.ts";
import { wholeSecondUtc } from "./utc-instant.ts";

const RUNGS = ["hosted", "local"];

const instructions = (value: unknown, path: string) => {
  const result = object(value, path, ["id", "digest"]);
  text(result.id, `${path}.id`);
  digest(result.digest, `${path}.digest`, 64);
};

/** One precision keeps `deadlineAt === startedAt + waitSeconds` exact. */
const instant = (value: unknown, path: string): number => {
  const time = wholeSecondUtc(text(value, path));
  if (time === null) {
    return invalid(
      path,
      "expected a whole-second UTC time like 2026-01-01T00:00:00Z"
    );
  }
  return time;
};

const attempt = (value: unknown, path: string) => {
  const result = object(value, path, [
    "kind",
    "attemptId",
    "rung",
    "reviewer",
    "subject",
    "provenance",
    "model",
    "harness",
    "instructions",
    "launch",
    "context",
    "startedAt",
    "deadlineAt",
    "observedAt",
    "state",
    "unavailableReason",
    "complete",
    "verdict",
    "findingIds",
    "nativeRef",
  ]);
  if (result.kind !== "general-review") {
    // Tenet shadow evidence is a separate contract with no slot in this gate.
    invalid(`${path}.kind`, "expected general-review evidence");
  }
  text(result.attemptId, `${path}.attemptId`);
  choice(result.rung, `${path}.rung`, RUNGS);
  text(result.reviewer, `${path}.reviewer`);
  subject(result.subject, `${path}.subject`, "pull_request");
  provenance(result.provenance, `${path}.provenance`);
  for (const key of ["model", "harness", "nativeRef"]) {
    if (result[key] !== null) {
      text(result[key], `${path}.${key}`);
    }
  }
  if (result.instructions !== null) {
    instructions(result.instructions, `${path}.instructions`);
  }
  choice(result.launch, `${path}.launch`, [
    "separate-invocation",
    "author-subagent",
    "unknown",
  ]);
  choice(result.context, `${path}.context`, ["none", "inherited", "unknown"]);
  const started = instant(result.startedAt, `${path}.startedAt`);
  const observed = instant(result.observedAt, `${path}.observedAt`);
  if (observed < started) {
    invalid(`${path}.observedAt`, "observation cannot precede startedAt");
  }
  const deadline =
    result.deadlineAt === null
      ? null
      : instant(result.deadlineAt, `${path}.deadlineAt`);
  if (deadline === null ? result.rung === "hosted" : deadline <= started) {
    invalid(
      `${path}.deadlineAt`,
      "expected a deadline after startedAt; hosted attempts require one"
    );
  }
  choice(result.state, `${path}.state`, [
    "completed",
    "pending",
    "failed",
    "canceled",
    "unavailable",
  ]);
  choice(
    result.unavailableReason,
    `${path}.unavailableReason`,
    result.state === "unavailable"
      ? ["rate-limit", "error", "timeout", "unknown"]
      : [null]
  );
  if (
    result.unavailableReason === "timeout" &&
    (deadline === null || observed < deadline)
  ) {
    invalid(
      `${path}.unavailableReason`,
      "a timeout requires a deadline that observedAt has reached"
    );
  }
  choice(result.complete, `${path}.complete`, [true, false]);
  choice(result.verdict, `${path}.verdict`, ["passed", "failed", "unknown"]);
  const findingIds =
    result.findingIds === null
      ? []
      : array(result.findingIds, `${path}.findingIds`);
  for (const [index, id] of findingIds.entries()) {
    text(id, `${path}.findingIds[${index}]`);
  }
  if (result.verdict === "failed" && findingIds.length === 0) {
    // Without a ledger entry, dropping this attempt would erase its verdict.
    invalid(
      `${path}.findingIds`,
      "a failed verdict must reference at least one ledger entry"
    );
  }
};

export const reviewAttempts = (value: unknown, path: string) => {
  for (const [index, item] of array(value, path).entries()) {
    attempt(item, `${path}[${index}]`);
  }
};

const resolution = (value: unknown, path: string) => {
  const common = ["kind", "provenance", "nativeRef"];
  const result = object(value, path, [
    ...common,
    "subject",
    "attemptId",
    "disposition",
    "policyRevision",
    "policyDigest",
  ]);
  choice(result.kind, `${path}.kind`, [
    "native",
    "configured-native",
    "follow-up-review",
  ]);
  if (result.kind === "native") {
    object(value, path, common);
  } else if (result.kind === "configured-native") {
    object(value, path, [...common, "policyRevision", "policyDigest"]);
    digest(result.policyRevision, `${path}.policyRevision`, 40);
    digest(result.policyDigest, `${path}.policyDigest`, 64);
  } else {
    subject(result.subject, `${path}.subject`, "pull_request");
    text(result.attemptId, `${path}.attemptId`);
    choice(result.disposition, `${path}.disposition`, ["fixed", "dismissed"]);
  }
  provenance(result.provenance, `${path}.provenance`);
  text(result.nativeRef, `${path}.nativeRef`);
};

const findingSourceAccounts = (value: unknown, path: string) => {
  const seen = new Set<unknown>();
  const accounts = new Set<unknown>();
  for (const [index, entry] of array(value, path).entries()) {
    const at = `${path}[${index}]`;
    const account = object(entry, at, ["reviewer", "accountId", "actorType"]);
    text(account.reviewer, `${at}.reviewer`);
    count(account.accountId, `${at}.accountId`);
    if (
      account.accountId === 0 ||
      seen.has(account.reviewer) ||
      accounts.has(account.accountId)
    ) {
      invalid(at, "expected unique nonzero source account");
    }
    seen.add(account.reviewer);
    accounts.add(account.accountId);
    choice(account.actorType, `${at}.actorType`, ["Bot"]);
  }
};

const findingCoverage = (value: unknown, path: string) => {
  const coverage = object(value, path, [
    "subject",
    "provenance",
    "legacySources",
    "policyRevision",
    "policyDigest",
    "sourceAccounts",
    "references",
  ]);
  if (Object.hasOwn(coverage, "subject")) {
    subject(coverage.subject, `${path}.subject`, "pull_request");
  }
  if (Object.hasOwn(coverage, "provenance")) {
    provenance(coverage.provenance, `${path}.provenance`);
  }
  if (Object.hasOwn(coverage, "legacySources")) {
    for (const [index, bindingValue] of array(
      coverage.legacySources,
      `${path}.legacySources`
    ).entries()) {
      const location = `${path}.legacySources[${index}]`;
      const entry = object(bindingValue, location, [
        "kind",
        "reviewer",
        "id",
        "attemptId",
        "nativeRef",
        "reportingSource",
      ]);
      choice(entry.kind, `${location}.kind`, ["finding", "adverse-review"]);
      for (const key of ["reviewer", "id", "attemptId", "nativeRef"]) {
        text(entry[key], `${location}.${key}`);
      }
      const source = object(
        entry.reportingSource,
        `${location}.reportingSource`,
        ["accountId", "actorType"]
      );
      count(source.accountId, `${location}.reportingSource.accountId`);
      if (source.accountId === 0) {
        invalid(
          `${location}.reportingSource.accountId`,
          "expected a positive account ID"
        );
      }
      choice(source.actorType, `${location}.reportingSource.actorType`, [
        "Bot",
      ]);
    }
  }
  digest(coverage.policyRevision, `${path}.policyRevision`, 40);
  digest(coverage.policyDigest, `${path}.policyDigest`, 64);
  findingSourceAccounts(coverage.sourceAccounts, `${path}.sourceAccounts`);
  for (const [index, entry] of array(
    coverage.references,
    `${path}.references`
  ).entries()) {
    text(entry, `${path}.references[${index}]`);
  }
};

export const reviewFindings: (
  value: unknown,
  path: string
) => asserts value is ReviewFindingLedger = (value, path) => {
  const ledger = object(value, path, ["recorded", "findings", "coverage"]);
  if (ledger.coverage !== undefined) {
    findingCoverage(ledger.coverage, `${path}.coverage`);
  }
  choice(ledger.recorded, `${path}.recorded`, [true, false]);
  for (const [index, item] of array(
    ledger.findings,
    `${path}.findings`
  ).entries()) {
    const location = `${path}.findings[${index}]`;
    const finding = object(item, location, [
      "kind",
      "reviewer",
      "id",
      "attemptId",
      "nativeRef",
      "resolution",
      "reportingSource",
    ]);
    if (finding.reportingSource !== undefined) {
      const source = object(
        finding.reportingSource,
        `${location}.reportingSource`,
        ["accountId", "actorType"]
      );
      count(source.accountId, `${location}.reportingSource.accountId`);
      if (source.accountId === 0) {
        invalid(
          `${location}.reportingSource.accountId`,
          "expected a positive account ID"
        );
      }
      choice(source.actorType, `${location}.reportingSource.actorType`, [
        "Bot",
      ]);
    }
    choice(finding.kind, `${location}.kind`, ["finding", "adverse-review"]);
    for (const key of ["reviewer", "id", "attemptId", "nativeRef"]) {
      text(finding[key], `${location}.${key}`);
    }
    if (finding.resolution !== null) {
      resolution(finding.resolution, `${location}.resolution`);
    }
  }
};

export const reviewLadder = (value: unknown, path: string) => {
  if (value === null) {
    return;
  }
  const ladder = object(value, path, ["subject", "provenance", "exhausted"]);
  subject(ladder.subject, `${path}.subject`, "pull_request");
  provenance(ladder.provenance, `${path}.provenance`);
  choice(ladder.exhausted, `${path}.exhausted`, [true, false]);
};

export const agentReviewPolicy: (
  value: unknown,
  path: string
) => asserts value is AgentReviewPolicy = (value, path) => {
  const result = object(value, path, [
    "reviewers",
    "instructions",
    "ladder",
    "findingSources",
  ]);
  if (result.findingSources !== undefined) {
    const sources = object(result.findingSources, `${path}.findingSources`, [
      "policyRevision",
      "policyDigest",
      "reviewers",
      "sourceAccounts",
    ]);
    findingSourceAccounts(
      sources.sourceAccounts,
      `${path}.findingSources.sourceAccounts`
    );
    digest(sources.policyRevision, `${path}.findingSources.policyRevision`, 40);
    digest(sources.policyDigest, `${path}.findingSources.policyDigest`, 64);
    const names = array(sources.reviewers, `${path}.findingSources.reviewers`);
    for (const [index, name] of names.entries()) {
      text(name, `${path}.findingSources.reviewers[${index}]`);
    }
    if (new Set(names).size !== names.length) {
      invalid(`${path}.findingSources.reviewers`, "expected unique reporters");
    }
  }
  const reviewers = array(result.reviewers, `${path}.reviewers`);
  if (reviewers.length === 0) {
    invalid(`${path}.reviewers`, "at least one eligible reviewer is required");
  }
  const seen = new Set<unknown>();
  let local = false;
  for (const [index, item] of reviewers.entries()) {
    const location = `${path}.reviewers[${index}]`;
    const reviewer = producer(item, location, [
      "reviewer",
      "rung",
      "waitSeconds",
    ]);
    text(reviewer.reviewer, `${location}.reviewer`);
    choice(reviewer.rung, `${location}.rung`, RUNGS);
    if (reviewer.rung === "hosted") {
      // Consumer-configured and finite: there is no default wait.
      count(reviewer.waitSeconds, `${location}.waitSeconds`);
      if (reviewer.waitSeconds === 0) {
        invalid(`${location}.waitSeconds`, "expected a positive wait");
      }
    } else {
      local = true;
      if ("waitSeconds" in reviewer) {
        invalid(`${location}.waitSeconds`, "only hosted reviewers wait");
      }
    }
    if (seen.has(reviewer.reviewer)) {
      invalid(`${location}.reviewer`, "duplicate reviewer");
    }
    seen.add(reviewer.reviewer);
  }
  const trusted = array(result.instructions, `${path}.instructions`);
  for (const [index, item] of trusted.entries()) {
    instructions(item, `${path}.instructions[${index}]`);
  }
  if (local && trusted.length === 0) {
    invalid(
      `${path}.instructions`,
      "local reviewers require trusted fixed instructions"
    );
  }
  producer(result.ladder, `${path}.ladder`);
};
