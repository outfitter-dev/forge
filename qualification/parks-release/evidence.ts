import type {
  CandidateObservation,
  SourcePullRequest,
  TrialLedger,
  TrialPolicy,
} from "./types.ts";

/**
 * Recorded, read-only evidence for the Parks 0.17.0 version PR and the 0.16.0
 * delivery, collected on December 18, 2026 from GitHub and the npm registry.
 * Each fact names where it came from in docs/parks-release-rehearsal.md.
 */

const REPOSITORY = "outfitter-dev/parks";

/** Proposed for this trial only. No grant exists, so delivery stops for the release owner. */
export const parksTrialPolicy: TrialPolicy = {
  automaticBumps: ["patch", "minor"],
  channel: "latest",
  grant: false,
  holdLabel: "forge:hold",
  packageInputs: [
    "packages/parks/",
    "docs/ui.md",
    "docs/authoring.md",
    "THIRD_PARTY_NOTICES.md",
  ],
  packages: ["@outfitter/parks"],
  releaseMachinery: [".github/workflows/", "scripts/bootstrap.sh"],
  repository: REPOSITORY,
  requiredCi: ["CI / check"],
  versionPrAuthor: "outfitter-dev[bot]",
};

export const commits = {
  /** Main after parks#155, which changed only release workflows. */
  mainToday: "5b73328be983384f53470144f2271ce9ba1ecc7b",
  /** parks#154 squash-merged through the merge queue; tagged @outfitter/parks@0.17.0. */
  merged0170: "f5c14c1ce6b0a8fd73f8cdfadc5e63f4d12b54f2",
  /** parks#138 merged; tagged @outfitter/parks@0.16.0 and published to npm. */
  release0160: "b38de73edcc0b4c44332726e2c030b053fc88889",
  /** Main when the version PR was generated. */
  versionBase: "1563335d8272d52ee36911dbe6f7d25688dfcef2",
  /** The version PR's single signed bot commit. */
  versionHead: "f4246b7631ccf34ac06428d5dbe6e31d32bffcc6",
} as const;

/** npm dist.integrity for @outfitter/parks@0.16.0, published 2026-12-15T13:31:53Z. */
export const integrity0160 =
  "sha512-+cAvKOuLqMz6tQuGcIn793MgWM19JqRPTI8s7QrC13IEpOGOvw2M0mvwPr+cBvmXIN7F7zgUE4Opk15nHFVrLQ==";

/**
 * The integrity Forge signed for 0.16.0, read from the AUTHORIZATION input logged by
 * publish run 49551399680 (jobs 152566393678 and 152566609615), recorded separately
 * from npm so the readback compares two independent sources.
 */
export const authorizedIntegrity0160 =
  "sha512-+cAvKOuLqMz6tQuGcIn793MgWM19JqRPTI8s7QrC13IEpOGOvw2M0mvwPr+cBvmXIN7F7zgUE4Opk15nHFVrLQ==";

/** Every PR merged between the 0.16.0 tag and the version PR's base, oldest first. */
export const sourcePullRequests: SourcePullRequest[] = [
  {
    changesets: [],
    files: [
      ".github/workflows/ci.yml",
      ".gitignore",
      "README.md",
      "scripts/check-navigation.ts",
      "scripts/trace-navigation.ts",
    ],
    number: 144,
  },
  {
    changesets: [],
    files: [".github/workflows/version-pr.yml"],
    number: 153,
  },
  {
    changesets: [],
    files: ["docs/releases.md"],
    number: 139,
  },
  {
    changesets: [],
    files: [
      "apps/showcase/demos/index.tsx",
      "apps/showcase/demos/patterns/approve-request.tsx",
      "apps/showcase/lib/nav.ts",
      "package.json",
      "scripts/check-approval.ts",
      "scripts/check-rendered.ts",
    ],
    number: 145,
  },
  {
    changesets: [],
    files: [
      "apps/showcase/demos/examples/feed.tsx",
      "apps/showcase/registry/app-shell/README.md",
      "apps/showcase/registry/app-shell/top-bar.tsx",
      "package.json",
      "registry.json",
      "scripts/check-rendered.ts",
      "scripts/check-top-bar.ts",
      "test/consumer/render-blocks.tsx",
    ],
    number: 152,
  },
  {
    changesets: [],
    files: [
      "README.md",
      "apps/showcase/app/fixtures/registry-extension/page.tsx",
      "apps/showcase/registry/app-shell/app-sidebar.tsx",
      "apps/showcase/registry/questionnaire-queue/questionnaire-queue.tsx",
      "scripts/check-registry-extensions.ts",
      "scripts/check-rendered.ts",
      "test/consumer/render-blocks.tsx",
    ],
    number: 151,
  },
  {
    changesets: [".changeset/quiet-action-feedback.md"],
    files: [".changeset/quiet-action-feedback.md", "docs/authoring.md"],
    number: 140,
  },
  {
    changesets: [".changeset/tidy-ui-adoption.md"],
    files: [
      ".changeset/tidy-ui-adoption.md",
      "docs/adopting-checks.md",
      "packages/parks/README.md",
    ],
    number: 141,
  },
  {
    changesets: [".changeset/clear-missing-target.md"],
    files: [
      ".changeset/clear-missing-target.md",
      "packages/parks/src/rules/cli.ts",
      "test/ui-rules.test.ts",
    ],
    number: 142,
  },
  {
    changesets: [".changeset/quiet-footnote.md"],
    files: [
      ".changeset/quiet-footnote.md",
      "apps/showcase/demos/examples/checkout.tsx",
      "apps/showcase/demos/examples/settings.tsx",
      "docs/ui.md",
      "packages/parks/src/components/footnote.tsx",
      "scripts/check-footnotes.ts",
      "scripts/check-form-controls.ts",
      "test/consumer/render.mjs",
    ],
    number: 143,
  },
  {
    changesets: [".changeset/chart-trend.md"],
    files: [
      ".changeset/chart-trend.md",
      "apps/showcase/demos/examples/dashboard.tsx",
      "docs/ui.md",
      "packages/parks/src/components/chart.tsx",
      "test/chart.test.ts",
    ],
    number: 147,
  },
  {
    changesets: [".changeset/participant-messages.md"],
    files: [
      ".changeset/participant-messages.md",
      "apps/showcase/demos/index.tsx",
      "apps/showcase/demos/participant-messages.tsx",
      "packages/parks/README.md",
      "packages/parks/src/components/message-composer.tsx",
      "packages/parks/src/components/message.tsx",
      "scripts/check-conversation.ts",
      "test/message.test.tsx",
    ],
    number: 148,
  },
  {
    changesets: [".changeset/shared-catalog-styles.md"],
    files: [
      ".changeset/shared-catalog-styles.md",
      "README.md",
      "packages/parks/src/rules/catalog-helpers.ts",
      "packages/parks/src/rules/catalog.ts",
      "packages/parks/src/rules/discover.ts",
      "scripts/visual-trace.ts",
      "test/ui-discover.test.ts",
      "test/ui-tokens.test.ts",
      "test/visual-trace.test.ts",
    ],
    number: 150,
  },
];

/** parks#154 file list, as GitHub reports it (D = removed, M = modified). */
export const versionPrFiles = [
  { path: ".changeset/chart-trend.md", status: "D" },
  { path: ".changeset/clear-missing-target.md", status: "D" },
  { path: ".changeset/participant-messages.md", status: "D" },
  { path: ".changeset/quiet-action-feedback.md", status: "D" },
  { path: ".changeset/quiet-footnote.md", status: "D" },
  { path: ".changeset/shared-catalog-styles.md", status: "D" },
  { path: ".changeset/tidy-ui-adoption.md", status: "D" },
  { path: "bun.lock", status: "M" },
  { path: "packages/parks/CHANGELOG.md", status: "M" },
  { path: "packages/parks/package.json", status: "M" },
];

export const changesets: CandidateObservation["changesets"] = [
  { bump: "minor", path: ".changeset/chart-trend.md" },
  { bump: "patch", path: ".changeset/clear-missing-target.md" },
  { bump: "minor", path: ".changeset/participant-messages.md" },
  { bump: "patch", path: ".changeset/quiet-action-feedback.md" },
  { bump: "minor", path: ".changeset/quiet-footnote.md" },
  { bump: "patch", path: ".changeset/shared-catalog-styles.md" },
  { bump: "patch", path: ".changeset/tidy-ui-adoption.md" },
];

/**
 * CI on exact commits. "CI / check" is the job of the CI workflow: PR run
 * 49618677781 on the head, merge-group run 49619461614 and push run
 * 49620278313 on f5c14c1, merge-group run 49625879029 and push run
 * 49626538784 on 5b73328. All succeeded.
 */
export const recordedCi: CandidateObservation["ci"] = {
  [commits.mainToday]: { "CI / check": "passed" },
  [commits.merged0170]: { "CI / check": "passed" },
  [commits.versionHead]: { "CI / check": "passed" },
};

/**
 * Release run 49620278047 and CI ran `check:consumer` on f5c14c1 and passed,
 * but neither records the digest of the archive it tested.
 */
export const recordedConsumer: CandidateObservation["consumer"] = {
  [commits.mainToday]: { integrity: null, state: "passed" },
  [commits.merged0170]: { integrity: null, state: "passed" },
};

export const emptyLedger = (): TrialLedger => ({
  attempts: [],
  pending: {},
  seenEvents: [],
});
