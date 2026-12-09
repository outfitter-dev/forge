import { expect } from "bun:test";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  emptyReviewLedgerEntry,
  readReviewLedger,
  replaceReviewLedger,
  ReviewLedgerError,
} from "../src/index.ts";
import type {
  CanonicalReviewLedgerEntry,
  ReviewLedgerEntry,
  ReviewLedgerLocation,
} from "../src/index.ts";
import { BASE, HEAD } from "./github-fixtures.ts";

export const OTHER = "c".repeat(40);
export const SNAPSHOT_AT = "2026-01-01T00:00:00Z";
export const SUBMITTED_AT = "2026-01-01T00:10:00Z";
export const BEFORE_NOW = "2026-01-01T00:59:59Z";
export const NOW = "2026-01-01T01:00:00Z";
export const AFTER_NOW = "2026-01-01T01:00:01Z";
export const LONG_AFTER_NOW = "2026-01-01T02:00:00Z";
/** A time no entry in these tests is ahead of. */
export const LATE = "2999-12-31T23:59:59Z";
/**
 * Stands for content that must never reach an error message. It is one token,
 * so a parser that quotes the word it stopped at quotes all of it.
 */
export const MARKER = "privateLedgerMarker";

/** The documented names for `example/project` number 12. */
export const ENTRY = "example+project+12.json";
export const LOCK = "example+project+12.lock";
export const BUSY = `${LOCK} exists: another replace holds it, or one that stopped left it behind`;

/** Owner-only modes cannot be asserted where the platform has no such modes. */
export const NO_MODES = process.platform === "win32";
/** An administrator reads a file whatever its mode says. */
export const READS_ANYTHING = NO_MODES || process.getuid?.() === 0;
/** A named pipe is made with the `mkfifo` command; without it those tests are skipped. */
export const NO_PIPES = Bun.which("mkfifo") === null;

export const roots: string[] = [];
export const pipes: string[] = [];
/** A state directory that does not exist yet, inside a directory the test removes. */
export const state = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-ledger-"));
  roots.push(root);
  return path.join(root, "state");
};
export const cleanupReviewLedgerFixtures = (): void => {
  for (const pipe of pipes.splice(0)) {
    // If an open is still waiting on the pipe, a writer lets it finish, so a
    // regression fails its test by timeout and does not hold the process.
    try {
      // oxlint-disable-next-line no-bitwise -- open flags are a bit set
      closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {
      // Nothing was waiting, which is the expected case.
    }
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
};

export const location = (
  directory: string,
  overrides: Partial<ReviewLedgerLocation> = {}
): ReviewLedgerLocation => ({
  directory,
  pullRequest: 12,
  repository: "example/project",
  ...overrides,
});

export const read = (
  directory: string,
  now = NOW,
  overrides: Partial<ReviewLedgerLocation> = {}
): Promise<ReviewLedgerEntry> =>
  readReviewLedger({ ...location(directory, overrides), now });

export const replace = (
  directory: string,
  expected: ReviewLedgerEntry,
  next: ReviewLedgerEntry,
  overrides: Partial<ReviewLedgerLocation> = {}
): Promise<"stored" | "conflict"> =>
  replaceReviewLedger(location(directory, overrides), expected, next);

export const entry = (
  overrides: Partial<CanonicalReviewLedgerEntry> = {}
): CanonicalReviewLedgerEntry => ({
  observedRevision: { baseSha: BASE, headSha: HEAD, observedAt: SNAPSHOT_AT },
  requiredReviewers: [
    { id: 31, kind: "team", slug: "maintainers" },
    { id: 7, kind: "user", login: "reviewer" },
  ],
  reviewBindings: {
    "900": {
      baseSha: BASE,
      headSha: HEAD,
      observedAt: SNAPSHOT_AT,
      submittedAt: SUBMITTED_AT,
    },
  },
  reviewFindings: { findings: [], recorded: false },
  ...overrides,
});

export const other = (): CanonicalReviewLedgerEntry =>
  entry({ requiredReviewers: [{ id: 5, kind: "user", login: "earlier" }] });

export const boundAt = (observedAt: string, submittedAt: string) => ({
  baseSha: BASE,
  headSha: HEAD,
  observedAt,
  submittedAt,
});

export const rejection = async (
  attempt: Promise<unknown>
): Promise<unknown> => {
  try {
    await attempt;
  } catch (error) {
    return error;
  }
  throw new Error("expected the operation to be rejected");
};

export const ledgerError = async (
  attempt: Promise<unknown>
): Promise<ReviewLedgerError> => {
  const error = await rejection(attempt);
  if (error instanceof ReviewLedgerError) {
    return error;
  }
  throw error;
};

/** What the state directory holds; nothing if it does not exist. */
export const names = (directory: string): string[] =>
  existsSync(directory) ? readdirSync(directory).toSorted() : [];
export const bytes = (directory: string, name = ENTRY): Buffer =>
  readFileSync(path.join(directory, name));
export const mode = (file: string): number => statSync(file).mode % 0o1000;

/** A state directory that already holds `contents` as the entry. */
export const seeded = (contents: string | Uint8Array): string => {
  const directory = state();
  mkdirSync(directory);
  writeFileSync(path.join(directory, ENTRY), contents);
  return directory;
};

/** A state directory whose entry was stored by the store itself. */
export const holding = async (stored: ReviewLedgerEntry): Promise<string> => {
  const directory = state();
  expect(await replace(directory, emptyReviewLedgerEntry(), stored)).toBe(
    "stored"
  );
  return directory;
};

export const CORRUPTED = [
  { contents: `{"requiredReviewers": [${MARKER}`, name: "is not JSON" },
  { contents: "", name: "is empty" },
  { contents: "null", name: "holds null" },
  {
    contents: JSON.stringify({ ...entry(), [MARKER]: true }),
    name: "has an unknown field",
  },
  {
    contents: JSON.stringify({ requiredReviewers: [] }),
    name: "is missing fields",
  },
  {
    contents: JSON.stringify(
      entry({
        reviewBindings: { "900": boundAt(SUBMITTED_AT, SUBMITTED_AT) },
      })
    ),
    name: "holds a binding observed when it was submitted",
  },
  {
    contents: Uint8Array.from([
      ...Buffer.from('{"observedRevision":null,"requiredReviewers":[{"id":7,'),
      ...Buffer.from('"kind":"user","login":"'),
      0xff,
      ...Buffer.from('"}],"reviewBindings":{}}'),
    ]),
    name: "is not UTF-8",
  },
];

export const BAD_REPOSITORIES = [
  "./x",
  "../x",
  "x/..",
  "x/.",
  "./..",
  "a/b/c",
  "a",
  "a/",
  "/a",
  "",
  String.raw`a\b/c`,
  String.raw`a/..\c`,
  "a/b\0c",
  "a b/c",
  " a/b",
  "a/b ",
  "a/b\n",
  "a/b\tc",
  "a+b/c",
  "a/b+c",
  "a/b~c",
  "é/b",
];

export const BAD_LOCATIONS = [
  { name: "a relative directory", overrides: { directory: "state/ledger" } },
  { name: "an empty directory", overrides: { directory: "" } },
  { name: "pull request 0", overrides: { pullRequest: 0 } },
  { name: "a negative pull request", overrides: { pullRequest: -12 } },
  { name: "a fractional pull request", overrides: { pullRequest: 1.5 } },
  {
    name: "a pull request that is no number",
    overrides: { pullRequest: Number.NaN },
  },
  {
    name: "a pull request too large to be exact",
    overrides: { pullRequest: 2 ** 53 },
  },
];

// Reading
