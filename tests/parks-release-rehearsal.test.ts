import { describe, expect, test } from "bun:test";

import { evaluateCandidate } from "../qualification/parks-release/evaluate.ts";
import {
  commits,
  emptyLedger,
  parksTrialPolicy,
  recordedConsumer,
} from "../qualification/parks-release/evidence.ts";
import { compareLockfiles } from "../qualification/parks-release/lockfile.ts";
import {
  mergedAt,
  recordedCases,
  versionPrAtCut,
  versionPrDiffDiagnostics,
} from "../qualification/parks-release/rehearse.ts";
import type {
  CandidateObservation,
  RegistryState,
  TrialLedger,
} from "../qualification/parks-release/types.ts";

const FORGE = "c".repeat(40);
const TESTED = `sha512-${"A".repeat(86)}==`;
const OTHER = `sha512-${"B".repeat(86)}==`;
const absent: RegistryState = { state: "absent" };

const lock = (version: string, extra = "") => `{
  "lockfileVersion": 2,
  "workspaces": {
    "packages/parks": {
      "name": "@outfitter/parks",
      "version": "${version}",
      "dependencies": {
        "react": "19.3.1",${extra}
      },
    },
  },
  "packages": {
    "react": ["react@19.3.1", "", {}, "sha512-x"],
  },
}
`;

const atCut = (): CandidateObservation =>
  versionPrAtCut({ result: "version-only" }, versionPrDiffDiagnostics(FORGE));

const withDigest = (
  candidate: CandidateObservation,
  integrity = TESTED
): CandidateObservation => ({
  ...candidate,
  consumer: {
    [commits.mainToday]: { integrity, state: "passed" },
    [commits.merged0170]: { integrity: TESTED, state: "passed" },
  },
});

const merged = (eventId = "e-merged") =>
  withDigest(mergedAt(atCut(), commits.merged0170, [], eventId));

const run = (
  candidate: CandidateObservation,
  registry: RegistryState = absent,
  ledger: TrialLedger = emptyLedger(),
  policy = parksTrialPolicy
) => evaluateCandidate(policy, candidate, registry, ledger);

describe("the recorded Parks history", () => {
  test("Forge's generated-diff contract objects only to the lockfile edit", () => {
    expect(versionPrDiffDiagnostics(FORGE)).toEqual([
      "Unexpected release diff entry: M bun.lock",
    ]);
  });

  test("each recorded case names an outcome, an owner and an action, and writes nothing", () => {
    const cases = recordedCases({ result: "version-only" }, FORGE);
    expect(
      cases.map(({ result }) => [
        result.decision.stage,
        result.decision.outcome,
        result.decision.owner,
      ])
    ).toEqual([
      ["admit", "advance", "forge"],
      ["qualify", "repair", "parks-engineering"],
      ["qualify", "repair", "parks-engineering"],
      ["deliver", "done", "forge"],
    ]);
    for (const { result } of cases) {
      expect(result.decision.wrote).toBe(false);
      expect(result.decision.action.length).toBeGreaterThan(0);
    }
    expect(recordedConsumer[commits.merged0170]?.integrity).toBeNull();
  });

  test("at the cut, every shipped source change had a changeset", () => {
    expect(run(atCut()).decision.reasons).toEqual([
      "bump:minor",
      `head:${commits.versionHead}`,
    ]);
  });

  test("with a recorded digest, the merged commit stops only for the missing grant", () => {
    const { decision } = run(merged());
    expect([decision.outcome, decision.owner, decision.reasons]).toEqual([
      "stop",
      "release-owner",
      ["no-standing-grant"],
    ]);
  });

  test("with a grant, the merged commit would dispatch once and reserve the line", () => {
    const result = run(merged(), absent, emptyLedger(), {
      ...parksTrialPolicy,
      grant: true,
    });
    expect([result.decision.stage, result.decision.outcome]).toEqual([
      "deliver",
      "advance",
    ]);
    expect(result.ledger.pending).toEqual({
      "@outfitter/parks#latest": "@outfitter/parks@0.17.0",
    });
  });

  test("today, a moved main sends the provenance question to the release owner", () => {
    const today = withDigest(
      mergedAt(
        atCut(),
        commits.mainToday,
        [".github/workflows/release.yml"],
        "e-today"
      )
    );
    const { decision } = run(today);
    expect([decision.outcome, decision.owner]).toEqual([
      "stop",
      "release-owner",
    ]);
    expect(decision.reasons).toEqual([
      "release-machinery-moved",
      "provenance-source-differs-from-tag",
    ]);
  });

  test("a different archive on the moved main is a repair, not a pass", () => {
    const today = withDigest(
      mergedAt(atCut(), commits.mainToday, [], "e-today"),
      OTHER
    );
    expect(run(today).decision.reasons).toEqual(["artifact-digest-mismatch"]);
  });

  test("a failed packed consumer check stops for Parks engineering instead of waiting", () => {
    const failed: CandidateObservation = {
      ...merged(),
      consumer: {
        [commits.merged0170]: { integrity: TESTED, state: "failed" },
      },
    };
    const { decision } = run(failed);
    expect([decision.outcome, decision.owner, decision.reasons]).toEqual([
      "stop",
      "parks-engineering",
      [`consumer-check-failed@${commits.merged0170}`],
    ]);
  });

  test("a missing packed consumer check waits on Forge", () => {
    const { decision } = run({ ...merged(), consumer: {} });
    expect([decision.outcome, decision.owner, decision.reasons]).toEqual([
      "wait",
      "forge",
      ["consumer-check-missing"],
    ]);
  });

  test("package changes on a moved main wait for the next cut", () => {
    const today = withDigest(
      mergedAt(atCut(), commits.mainToday, ["packages/parks/src/a.ts"], "e")
    );
    expect(run(today).decision.reasons).toEqual(["package-inputs-moved"]);
  });
});

const compare = (base: string, head: string) =>
  compareLockfiles({
    base,
    fromVersion: "0.16.0",
    head,
    toVersion: "0.17.0",
    workspace: "packages/parks",
  });

describe("the product-owned lockfile comparison", () => {
  test("a version-only edit to the Parks workspace passes", () => {
    expect(compare(lock("0.16.0"), lock("0.17.0"))).toEqual({
      result: "version-only",
    });
  });

  test("a dependency change fails and stops for Parks engineering", () => {
    const result = compare(lock("0.16.0"), lock("0.17.0", ' "zod": "4.0.0",'));
    expect(result.result).toBe("changed");
    const { decision } = run({ ...atCut(), lockfile: result });
    expect([decision.outcome, decision.owner]).toEqual([
      "stop",
      "parks-engineering",
    ]);
  });

  test("a version moved in another workspace fails", () => {
    expect(compare(lock("0.16.0"), lock("0.16.0")).result).toBe("changed");
  });

  test("an unknown format is a repair, and corrected evidence earns a fresh decision", () => {
    const unknown = compare(
      lock("0.16.0").replace('"lockfileVersion": 2', '"lockfileVersion": 3'),
      lock("0.17.0")
    );
    expect(unknown.result).toBe("unknown-format");
    const first = run({ ...atCut(), lockfile: unknown });
    expect([first.decision.outcome, first.decision.owner]).toEqual([
      "repair",
      "parks-engineering",
    ]);
    const corrected = run(
      {
        ...atCut(),
        eventId: "e-corrected",
        lockfile: { result: "version-only" },
      },
      absent,
      first.ledger
    );
    expect(corrected.decision.outcome).toBe("advance");
  });

  test("an empty member or element is not erased into valid text", () => {
    for (const broken of [
      lock("0.17.0", '\n        "x": {,},'),
      lock("0.17.0", '\n        "x": [,],'),
    ]) {
      expect(compare(lock("0.16.0"), broken).result).toBe("unknown-format");
    }
  });

  test("unparseable text is a repair, never a pass", () => {
    expect(compare("not json", lock("0.17.0")).result).toBe("unknown-format");
  });
});

describe("replayed events", () => {
  test("a late CI result waits, then advances on the fresh result", () => {
    const pending = { ...atCut(), ci: { [commits.versionHead]: {} } };
    const first = run(pending);
    expect([first.decision.outcome, first.decision.reasons]).toEqual([
      "wait",
      [`ci-missing:CI / check@${commits.versionHead}`],
    ]);
    expect(
      run({ ...atCut(), eventId: "e-late" }, absent, first.ledger).decision
        .outcome
    ).toBe("advance");
  });

  test("CI from an older head never counts for a stale version PR", () => {
    const stale = { ...atCut(), mainTip: commits.merged0170 };
    expect(run(stale).decision.reasons).toEqual(["stale-head"]);
  });

  test("a new hold stops a candidate that was eligible", () => {
    const held = atCut();
    held.versionPr.labels = ["forge:hold"];
    const { decision } = run(held);
    expect([decision.outcome, decision.owner]).toEqual(["stop", "hold-owner"]);
  });

  test("an incomplete package set holds its line", () => {
    const { decision, ledger } = run(merged(), {
      missing: ["@outfitter/parks-icons"],
      state: "partial",
    });
    expect([decision.outcome, decision.stage]).toEqual(["stop", "deliver"]);
    const later = run(
      { ...merged("e-next"), version: "0.18.0" },
      absent,
      ledger,
      { ...parksTrialPolicy, grant: true }
    );
    expect(later.decision.reasons).toEqual(["line-has-pending-release"]);
  });

  test("a second event for a dispatched release reconciles instead of dispatching again", () => {
    const granted = { ...parksTrialPolicy, grant: true };
    const first = run(merged("e-first"), absent, emptyLedger(), granted);
    expect(first.decision.outcome).toBe("advance");
    const second = run(merged("e-second"), absent, first.ledger, granted);
    expect([second.decision.outcome, second.decision.reasons]).toEqual([
      "reconcile",
      ["attempt-dispatched"],
    ]);
  });

  test("a duplicate event takes no action", () => {
    const first = run(merged("e-dup"));
    const again = run(merged("e-dup"), absent, first.ledger);
    expect(again.decision.reasons).toEqual(["duplicate-event"]);
    expect(again.ledger).toEqual(first.ledger);
  });

  test("an uncertain dispatch reconciles instead of dispatching again", () => {
    const ledger: TrialLedger = {
      ...emptyLedger(),
      attempts: [
        {
          integrity: TESTED,
          sourceSha: commits.merged0170,
          status: "uncertain",
          version: "0.17.0",
        },
      ],
    };
    expect(run(merged(), absent, ledger).decision.outcome).toBe("reconcile");
  });

  test("a matching registry readback ends the release with no write, even when automatic", () => {
    const result = run(
      merged(),
      { integrity: TESTED, state: "published" },
      {
        ...emptyLedger(),
        pending: { "@outfitter/parks#latest": "@outfitter/parks@0.17.0" },
      },
      { ...parksTrialPolicy, grant: true }
    );
    expect(result.decision.outcome).toBe("done");
    expect(result.ledger.pending).toEqual({});
  });

  test("different bytes in the registry stop the line", () => {
    expect(
      run(merged(), { integrity: OTHER, state: "published" }).decision.reasons
    ).toEqual(["registry-integrity-mismatch"]);
  });

  test("an unavailable registry read is not absence", () => {
    expect(run(merged(), { state: "unavailable" }).decision.outcome).toBe(
      "wait"
    );
  });

  test("one pending release per package and channel", () => {
    const ledger: TrialLedger = {
      ...emptyLedger(),
      pending: { "@outfitter/parks#latest": "@outfitter/parks@0.16.0" },
    };
    expect(run(merged(), absent, ledger).decision.reasons).toEqual([
      "line-has-pending-release",
    ]);
  });

  test("a major goes to the release owner, and an uncovered source change is a repair", () => {
    const major = {
      ...atCut(),
      changesets: [{ bump: "major" as const, path: "x" }],
    };
    expect(run(major).decision.owner).toBe("release-owner");
    const uncovered = {
      ...atCut(),
      sourcePullRequests: [
        { changesets: [], files: ["docs/ui.md"], number: 999 },
      ],
    };
    expect(run(uncovered).decision.reasons).toEqual([
      "source-without-changeset:#999",
    ]);
  });
});
