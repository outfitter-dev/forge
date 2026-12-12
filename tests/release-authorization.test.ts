import { describe, expect, test } from "bun:test";

import {
  authorizedPublication,
  claimReleaseAuthorization,
  evaluateNpmEvidence,
  evaluatePublishDispatch,
  releaseAuthorizationDigest,
} from "../src/index.ts";
import type {
  PublishDispatchObservation,
  ReleaseAuthorization,
} from "../src/index.ts";
import { found, npmPolicy } from "./npm-fixtures.ts";

const integrity = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;
const authorization = (
  overrides: Partial<ReleaseAuthorization> = {}
): ReleaseAuthorization => ({
  expiresAt: "2026-12-04T13:00:00Z",
  integrity,
  packageName: "@example/canary",
  publisher: {
    dispatcher: "example-forge[bot]",
    environment: "npm-forge",
    repository: "example/forge",
    workflowPath: ".github/workflows/npm-publish.yml",
    workflowSha: "b".repeat(40),
  },
  releaseId: "canary-0.0.1",
  sourceRepository: "example/canary",
  sourceSha: "a".repeat(40),
  tag: "latest",
  version: "0.0.1",
  ...overrides,
});
const digest = (value = authorization()) => {
  const result = releaseAuthorizationDigest(value);
  if (result === null) {
    throw new Error("fixture authorization is invalid");
  }
  return result;
};
const observation = (
  overrides: Partial<PublishDispatchObservation> = {}
): PublishDispatchObservation => ({
  digest: digest(),
  environment: "npm-forge",
  integrity,
  observedAt: "2026-12-04T12:10:00Z",
  packageName: "@example/canary",
  publisherRepository: "example/forge",
  sourceRepository: "example/canary",
  sourceSha: "a".repeat(40),
  tag: "latest",
  triggeringActor: "example-forge[bot]",
  version: "0.0.1",
  workflowPath: ".github/workflows/npm-publish.yml",
  workflowSha: "b".repeat(40),
  ...overrides,
});
const NOW = "2026-12-04T12:00:00Z";

describe("release authorization digest", () => {
  test("is stable across key order and changes with any bound field", () => {
    const reordered = Object.fromEntries(
      Object.entries(authorization()).toReversed()
    ) as unknown as ReleaseAuthorization;
    expect(digest(reordered)).toBe(digest());
    for (const change of [
      { version: "0.0.2" },
      { tag: "next" },
      { sourceSha: "c".repeat(40) },
      { integrity: `sha512-${Buffer.alloc(64, 8).toString("base64")}` },
      { expiresAt: "2026-12-04T13:00:01Z" },
      { releaseId: "canary-0.0.1-b" },
      { sourceRepository: "example/fork" },
      { packageName: "@example/other" },
      {
        publisher: { ...authorization().publisher, dispatcher: "someone" },
      },
      {
        publisher: { ...authorization().publisher, environment: "npm" },
      },
      {
        publisher: {
          ...authorization().publisher,
          repository: "example/other",
        },
      },
      {
        publisher: {
          ...authorization().publisher,
          workflowPath: ".github/workflows/other.yml",
        },
      },
      {
        publisher: {
          ...authorization().publisher,
          workflowSha: "f".repeat(40),
        },
      },
    ]) {
      expect(digest(authorization(change))).not.toBe(digest());
    }
  });

  test.each([
    ["unknown field", { ...authorization(), extra: true }],
    ["short sha", authorization({ sourceSha: "abc" })],
    ["bad integrity", authorization({ integrity: "sha512-xyz" })],
    ["bad version", authorization({ version: "1.2" })],
    ["numeric tag", authorization({ tag: "1.x" })],
    ["wildcard tag", authorization({ tag: "x" })],
    [
      "non-canonical integrity",
      authorization({ integrity: `${integrity.slice(0, -4)}BB==` }),
    ],
    ["build metadata", authorization({ version: "0.0.1+build.1" })],
    ["prerelease on latest", authorization({ version: "0.0.2-beta.1" })],
    ["dot-dot repository", authorization({ sourceRepository: "owner/.." })],
    ["leading-hyphen owner", authorization({ sourceRepository: "-o/x" })],
    ["dot-dot release id", authorization({ releaseId: ".." })],
    ["blocked package name", authorization({ packageName: "node_modules" })],
    ["array", []],
    ["null", null],
    [
      "fractional expiry",
      authorization({ expiresAt: "2026-12-04T13:00:00.5Z" }),
    ],
    [
      "workflow outside .github/workflows",
      authorization({
        publisher: {
          ...authorization().publisher,
          workflowPath: "publish.yml",
        },
      }),
    ],
  ])("rejects %s", (_name, value) => {
    expect(
      releaseAuthorizationDigest(value as ReleaseAuthorization)
    ).toBeNull();
  });
});

describe("claiming an authorization", () => {
  test("claims a fresh authorization once and records it", () => {
    const first = claimReleaseAuthorization(authorization(), [], NOW);
    expect(first).toEqual({
      authorization: authorization(),
      decision: "claim",
      digest: digest(),
      entry: { digest: digest(), releaseId: "canary-0.0.1" },
    });
    if (first.decision !== "claim") {
      throw new Error("expected claim");
    }
    expect(
      claimReleaseAuthorization(authorization(), [first.entry], NOW)
    ).toEqual({ decision: "refuse", digest: digest(), reason: "replayed" });
  });

  test("refuses a changed authorization that reuses a spent release id", () => {
    const spent = { digest: digest(), releaseId: "canary-0.0.1" };
    expect(
      claimReleaseAuthorization(
        authorization({ version: "0.0.2" }),
        [spent],
        NOW
      )
    ).toMatchObject({ decision: "refuse", reason: "release-id-reused" });
  });

  test("refuses an authorization valid for more than a day", () => {
    expect(
      claimReleaseAuthorization(
        authorization({ expiresAt: "2026-12-05T12:00:01Z" }),
        [],
        NOW
      )
    ).toMatchObject({ decision: "refuse", reason: "lifetime-too-long" });
    expect(
      claimReleaseAuthorization(
        authorization({ expiresAt: "2026-12-05T12:00:00Z" }),
        [],
        NOW
      )
    ).toMatchObject({ decision: "claim" });
  });

  test("allows a prerelease on its own channel", () => {
    expect(
      claimReleaseAuthorization(
        authorization({ tag: "next", version: "0.0.2-beta.1" }),
        [],
        NOW
      )
    ).toMatchObject({ decision: "claim" });
  });

  test("refuses an expired authorization, including at the exact instant", () => {
    expect(
      claimReleaseAuthorization(authorization(), [], "2026-12-04T13:00:00Z")
    ).toMatchObject({ decision: "refuse", reason: "expired" });
  });

  test.each([
    ["malformed entry", [{ digest: "nope", releaseId: "x" }]],
    ["extra field", [{ digest: digest(), extra: 1, releaseId: "x" }]],
    ["not an array", { length: 0 }],
    [
      "duplicate",
      [
        { digest: `sha256-${"1".repeat(64)}`, releaseId: "x" },
        { digest: `sha256-${"1".repeat(64)}`, releaseId: "x" },
      ],
    ],
    [
      "repeated release id",
      [
        { digest: `sha256-${"1".repeat(64)}`, releaseId: "x" },
        { digest: `sha256-${"2".repeat(64)}`, releaseId: "x" },
      ],
    ],
    // oxlint-disable-next-line no-sparse-arrays -- deliberate sparse-array input to verify validator rejection
    ["sparse", [, { digest: `sha256-${"1".repeat(64)}`, releaseId: "x" }]],
    [
      "over-limit",
      Array.from({ length: 10_001 }, (_, index) => ({
        digest: `sha256-${index.toString(16).padStart(64, "0")}`,
        releaseId: `r${index}`,
      })),
    ],
  ])("fails closed on a %s ledger", (_name, ledger) => {
    expect(
      claimReleaseAuthorization(authorization(), ledger as never, NOW)
    ).toMatchObject({ decision: "refuse", reason: "invalid-ledger" });
  });

  test("fails closed on an invalid clock or authorization", () => {
    expect(claimReleaseAuthorization(authorization(), [], "now")).toMatchObject(
      { reason: "invalid-clock" }
    );
    expect(
      claimReleaseAuthorization(authorization({ tag: "" }), [], NOW)
    ).toMatchObject({ digest: null, reason: "invalid-authorization" });
  });
});

describe("publisher run check", () => {
  test("allows the publish when every bound fact matches", () => {
    expect(evaluatePublishDispatch(authorization(), observation())).toEqual({
      decision: "publish",
      digest: digest(),
      reasons: [],
    });
  });

  test.each([
    [{ digest: `sha256-${"0".repeat(64)}` }, "digest-mismatch"],
    [{ observedAt: "2026-12-04T13:00:00Z" }, "expired"],
    [{ workflowSha: "d".repeat(40) }, "publisher-mismatch"],
    [{ workflowPath: ".github/workflows/other.yml" }, "publisher-mismatch"],
    [{ environment: "npm" }, "publisher-mismatch"],
    [{ publisherRepository: "example/fork" }, "publisher-mismatch"],
    [{ triggeringActor: "someone" }, "dispatcher-mismatch"],
    [{ sourceSha: "e".repeat(40) }, "source-mismatch"],
    [{ sourceRepository: "example/fork" }, "source-mismatch"],
    [{ version: "0.0.2" }, "package-mismatch"],
    [{ tag: "next" }, "package-mismatch"],
    [{ packageName: "@example/other" }, "package-mismatch"],
    [
      { integrity: `sha512-${Buffer.alloc(64, 9).toString("base64")}` },
      "integrity-mismatch",
    ],
  ] as const)("refuses %o with %s", (change, reason) => {
    expect(
      evaluatePublishDispatch(authorization(), observation(change))
    ).toMatchObject({ decision: "refuse", reasons: [reason] });
  });

  test("a changed authorization no longer matches the dispatched digest", () => {
    expect(
      evaluatePublishDispatch(
        authorization({ version: "0.0.2" }),
        observation({ version: "0.0.2" })
      )
    ).toMatchObject({ decision: "refuse", reasons: ["digest-mismatch"] });
  });

  test("reports every mismatch at once", () => {
    expect(
      evaluatePublishDispatch(
        authorization(),
        observation({ sourceSha: "e".repeat(40), triggeringActor: "someone" })
      ).reasons
    ).toEqual(["dispatcher-mismatch", "source-mismatch"]);
  });

  test.each([
    ["digest", { digest: "sha256-short" }],
    ["observed time", { observedAt: "today" }],
    ["integrity", { integrity: "sha512-x" }],
    ["source repository", { sourceRepository: "nope" }],
  ])("fails closed on a malformed %s", (_name, change) => {
    expect(
      evaluatePublishDispatch(authorization(), observation(change))
    ).toMatchObject({ decision: "refuse", reasons: ["invalid-observation"] });
  });

  test("fails closed on malformed observations", () => {
    expect(
      evaluatePublishDispatch(authorization(), {
        ...observation(),
        token: "secret",
      } as PublishDispatchObservation)
    ).toMatchObject({ decision: "refuse", reasons: ["invalid-observation"] });
  });
});

describe("untrusted object shapes", () => {
  test("a non-enumerable field cannot hide from the digest", () => {
    const hidden = { ...authorization(), extra: true } as Record<
      string,
      unknown
    >;
    Object.defineProperty(hidden, "integrity", {
      enumerable: false,
      value: integrity,
    });
    expect(
      releaseAuthorizationDigest(hidden as unknown as ReleaseAuthorization)
    ).toBeNull();
  });

  test("a getter is read once, so the claim uses the value it validated", () => {
    let reads = 0;
    const shifting = { ...authorization() } as Record<string, unknown>;
    Object.defineProperty(shifting, "releaseId", {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? "canary-0.0.1" : "fresh-id";
      },
    });
    const spent = {
      digest: `sha256-${"1".repeat(64)}`,
      releaseId: "canary-0.0.1",
    };
    expect(
      claimReleaseAuthorization(
        shifting as unknown as ReleaseAuthorization,
        [spent],
        NOW
      )
    ).toMatchObject({ decision: "refuse", reason: "release-id-reused" });
  });

  test("accepts a null-prototype authorization", () => {
    const bare: unknown = Object.assign(Object.create(null), authorization());
    expect(releaseAuthorizationDigest(bare)).toBe(digest());
  });
});

describe("registry reconciliation", () => {
  test("maps an authorization to the publication Forge reads back", () => {
    const expected = authorizedPublication(authorization());
    expect(expected).toEqual({
      integrity,
      name: "@example/canary",
      tag: "latest",
      version: "0.0.1",
    });
    if (expected === null) {
      throw new Error("expected publication");
    }
    expect(
      evaluateNpmEvidence(expected, found(expected), {
        provenancePredicateType: npmPolicy().provenancePredicateType,
      })
    ).toEqual({ reasons: [], state: "complete" });
    expect(authorizedPublication(authorization({ tag: "" }))).toBeNull();
  });
});
