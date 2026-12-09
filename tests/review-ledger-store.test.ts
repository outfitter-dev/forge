import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { emptyReviewLedgerEntry } from "../src/index.ts";
import type { ReviewLedgerEntry } from "../src/index.ts";
import { BASE, HEAD } from "./github-fixtures.ts";
import {
  AFTER_NOW,
  BAD_LOCATIONS,
  BAD_REPOSITORIES,
  BEFORE_NOW,
  boundAt,
  bytes,
  cleanupReviewLedgerFixtures,
  CORRUPTED,
  ENTRY,
  entry,
  holding,
  LATE,
  ledgerError,
  LOCK,
  LONG_AFTER_NOW,
  MARKER,
  names,
  NO_PIPES,
  NOW,
  other,
  pipes,
  read,
  READS_ANYTHING,
  replace,
  seeded,
  SNAPSHOT_AT,
  state,
  SUBMITTED_AT,
} from "./review-ledger-store-fixtures.ts";

afterEach(cleanupReviewLedgerFixtures);
test("a pull request with no file has the empty entry, and reading creates nothing", async () => {
  const directory = state();
  expect(await read(directory)).toEqual(emptyReviewLedgerEntry());
  expect(existsSync(directory)).toBe(false);
  mkdirSync(directory);
  expect(await read(directory)).toEqual(emptyReviewLedgerEntry());
  expect(names(directory)).toEqual([]);
});

test("a read returns the stored entry, and an entry of its own each time", async () => {
  const directory = await holding(entry());
  const first = await read(directory);
  expect(first).toEqual(entry());
  first.requiredReviewers.push({ id: 8, kind: "user", login: "added" });
  first.observedRevision = null;
  expect(await read(directory)).toEqual(entry());
});

test("a read takes no lock: it succeeds while a lock file exists and leaves it", async () => {
  const directory = await holding(entry());
  writeFileSync(path.join(directory, LOCK), "");
  expect(await read(directory)).toEqual(entry());
  expect(names(directory)).toEqual([ENTRY, LOCK]);
});

test.each(CORRUPTED)(
  "a read of a stored entry that $name is refused, never read as empty",
  async ({ contents }) => {
    const directory = seeded(contents);
    const before = bytes(directory);
    const error = await ledgerError(read(directory, LATE));
    expect(error.code).toBe("entry-invalid");
    expect(error.message).toStartWith("stored entry: ");
    expect(error.message).not.toContain(MARKER);
    expect(bytes(directory)).toEqual(before);
    expect(names(directory)).toEqual([ENTRY]);
  }
);

test.skipIf(READS_ANYTHING)(
  "a stored entry that cannot be read is refused, not read as empty",
  async () => {
    const directory = await holding(entry());
    chmodSync(path.join(directory, ENTRY), 0o000);
    const reading = await ledgerError(read(directory));
    expect(reading.code).toBe("ledger-unavailable");
    expect(reading.message).toBe("could not read the entry: EACCES");
    const replacing = await ledgerError(
      replace(directory, emptyReviewLedgerEntry(), other())
    );
    expect(replacing.code).toBe("ledger-unavailable");
    expect(replacing.message).toBe("could not read the entry: EACCES");
    expect(names(directory)).toEqual([ENTRY]);
    chmodSync(path.join(directory, ENTRY), 0o600);
    expect(await read(directory)).toEqual(entry());
  }
);

test("a directory where the entry should be is refused, not read as empty", async () => {
  const directory = state();
  mkdirSync(path.join(directory, ENTRY), { recursive: true });
  const reading = await ledgerError(read(directory));
  expect(reading.code).toBe("ledger-unavailable");
  expect(reading.message).toBe("the entry is not a regular file");
  const replacing = await ledgerError(
    replace(directory, emptyReviewLedgerEntry(), entry())
  );
  expect(replacing.code).toBe("ledger-unavailable");
  expect(names(directory)).toEqual([ENTRY]);
  expect(lstatSync(path.join(directory, ENTRY)).isDirectory()).toBe(true);
});

// Opening a named pipe to read waits for a writer unless the open says not
// to. The timeout turns a store that waits into a failed test; it is far
// longer than the few milliseconds this takes, to leave room for a busy host.
test.skipIf(NO_PIPES)(
  "a named pipe where the entry should be is refused at once, and no lock is left",
  async () => {
    const directory = state();
    mkdirSync(directory);
    const pipe = path.join(directory, ENTRY);
    expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
    pipes.push(pipe);
    const reading = await ledgerError(read(directory));
    expect(reading.code).toBe("ledger-unavailable");
    expect(reading.message).toBe("the entry is not a regular file");
    const replacing = await ledgerError(
      replace(directory, emptyReviewLedgerEntry(), entry())
    );
    expect(replacing.code).toBe("ledger-unavailable");
    expect(replacing.message).toBe("the entry is not a regular file");
    expect(names(directory)).toEqual([ENTRY]);
    expect(lstatSync(pipe).isFIFO()).toBe(true);
  },
  10_000
);

test.each([`{"requiredReviewers": [${MARKER}`, MARKER, "", "{"])(
  "a file holding %p is refused with a message that quotes none of it",
  async (contents) => {
    const directory = seeded(contents);
    const reading = await ledgerError(read(directory));
    expect(reading.message).toBe("stored entry: expected UTF-8 JSON");
    const replacing = await ledgerError(
      replace(directory, emptyReviewLedgerEntry(), entry())
    );
    expect(replacing.message).toBe("stored entry: expected UTF-8 JSON");
    expect(replacing.code).toBe("entry-invalid");
  }
);

test.each([
  {
    name: "a snapshot",
    path: "observedRevision.observedAt",
    stored: entry({
      observedRevision: { baseSha: BASE, headSha: HEAD, observedAt: AFTER_NOW },
      reviewBindings: {},
    }),
  },
  {
    name: "a binding's submission",
    path: "reviewBindings.900.submittedAt",
    stored: entry({
      reviewBindings: { "900": boundAt(SNAPSHOT_AT, AFTER_NOW) },
    }),
  },
  {
    name: "a binding's snapshot",
    path: "reviewBindings.900.observedAt",
    stored: entry({
      reviewBindings: { "900": boundAt(AFTER_NOW, LONG_AFTER_NOW) },
    }),
  },
  {
    name: "a second binding's submission",
    path: "reviewBindings.901.submittedAt",
    stored: entry({
      reviewBindings: {
        "900": boundAt(SNAPSHOT_AT, SUBMITTED_AT),
        "901": boundAt(SNAPSHOT_AT, AFTER_NOW),
      },
    }),
  },
])(
  "a read refuses $name later than now as ahead of the clock, not as invalid",
  async ({ path: field, stored }) => {
    const directory = await holding(stored);
    const before = bytes(directory);
    const error = await ledgerError(read(directory, NOW));
    expect(error.code).toBe("entry-ahead-of-clock");
    expect(error.message).toStartWith(`stored entry: ${field}: `);
    expect(bytes(directory)).toEqual(before);
    expect(names(directory)).toEqual([ENTRY]);
    expect(await read(directory, LONG_AFTER_NOW)).toEqual(stored);
  }
);

test("a read accepts a snapshot and a binding at exactly now", async () => {
  const stored = entry({
    observedRevision: { baseSha: BASE, headSha: HEAD, observedAt: NOW },
    reviewBindings: { "900": boundAt(SNAPSHOT_AT, NOW) },
  });
  const directory = await holding(stored);
  expect(await read(directory, NOW)).toEqual(stored);
  const error = await ledgerError(read(directory, BEFORE_NOW));
  expect(error.code).toBe("entry-ahead-of-clock");
});

test.each([
  "2026-01-01",
  "2026-01-01T01:00:00.000Z",
  "2026-01-01T01:00:00+00:00",
  "2026-02-30T01:00:00Z",
  "",
  MARKER,
])("a read at the time %p is refused before anything is read", async (now) => {
  const directory = seeded(`{${MARKER}`);
  const error = await ledgerError(read(directory, now));
  expect(error.code).toBe("request-invalid");
  expect(error.message).toStartWith("now: expected ");
  expect(error.message).not.toContain(MARKER);
});

test("a read refuses an entry that is a symlink, to something or to nothing", async () => {
  const directory = state();
  const elsewhere = path.join(path.dirname(directory), "elsewhere.json");
  mkdirSync(directory);
  symlinkSync(elsewhere, path.join(directory, ENTRY));
  const dangling = await ledgerError(read(directory));
  expect(dangling.code).toBe("ledger-unavailable");
  expect(dangling.message).toBe("could not read the entry: ELOOP");
  writeFileSync(elsewhere, `${JSON.stringify(entry())}\n`);
  const live = await ledgerError(read(directory));
  expect(live.code).toBe("ledger-unavailable");
  expect(live.message).toBe("could not read the entry: ELOOP");
  expect(names(directory)).toEqual([ENTRY]);
});

test.each(["", path.sep, `${path.sep}.`])(
  "a state directory that is a symlink is refused, also when written with %p after it",
  async (suffix) => {
    const directory = state();
    const real = path.join(path.dirname(directory), "real");
    mkdirSync(real);
    writeFileSync(path.join(real, ENTRY), `${JSON.stringify(entry())}\n`);
    symlinkSync(real, directory);
    const refusal = "the state directory is a symlink or not a directory";
    const reading = await ledgerError(read(`${directory}${suffix}`));
    expect(reading.code).toBe("ledger-unavailable");
    expect(reading.message).toBe(refusal);
    const replacing = await ledgerError(
      replace(`${directory}${suffix}`, entry(), other())
    );
    expect(replacing.code).toBe("ledger-unavailable");
    expect(replacing.message).toBe(refusal);
    expect(names(real)).toEqual([ENTRY]);
    expect(JSON.parse(bytes(real).toString("utf-8"))).toEqual(entry());
  }
);

test("a file where the state directory should be is refused", async () => {
  const directory = state();
  writeFileSync(directory, "obstruction");
  const reading = await ledgerError(read(directory));
  expect(reading.code).toBe("ledger-unavailable");
  const replacing = await ledgerError(
    replace(directory, emptyReviewLedgerEntry(), entry())
  );
  expect(replacing.code).toBe("ledger-unavailable");
  expect(readFileSync(directory, "utf-8")).toBe("obstruction");
});

test("a state directory that cannot be looked for is refused, not read as missing", async () => {
  const obstruction = state();
  writeFileSync(obstruction, "obstruction");
  const directory = path.join(obstruction, "ledger");
  const reading = await ledgerError(read(directory));
  expect(reading.code).toBe("ledger-unavailable");
  const replacing = await ledgerError(
    replace(directory, emptyReviewLedgerEntry(), entry())
  );
  expect(replacing.code).toBe("ledger-unavailable");
  expect(readFileSync(obstruction, "utf-8")).toBe("obstruction");
});

test.skipIf(READS_ANYTHING)(
  "a state directory behind a directory that cannot be searched is refused",
  async () => {
    const directory = await holding(entry());
    const parent = path.dirname(directory);
    chmodSync(parent, 0o000);
    try {
      const reading = await ledgerError(read(directory));
      expect(reading.code).toBe("ledger-unavailable");
      const replacing = await ledgerError(replace(directory, entry(), other()));
      expect(replacing.code).toBe("ledger-unavailable");
    } finally {
      chmodSync(parent, 0o700);
    }
    expect(await read(directory)).toEqual(entry());
  }
);

// Naming and requests

test("a repository is one file whatever case its name is written in", async () => {
  const directory = state();
  const mixed = { repository: "Example/Project" };
  expect(
    await replace(directory, emptyReviewLedgerEntry(), entry(), mixed)
  ).toBe("stored");
  expect(names(directory)).toEqual([ENTRY]);
  expect(await read(directory)).toEqual(entry());
  expect(await read(directory, NOW, { repository: "EXAMPLE/project" })).toEqual(
    entry()
  );
  expect(await replace(directory, entry(), other())).toBe("stored");
  expect(names(directory)).toEqual([ENTRY]);
  expect(await read(directory, NOW, mixed)).toEqual(other());
});

test.each(BAD_REPOSITORIES)(
  "the repository %p is refused before anything is created",
  async (repository) => {
    const directory = state();
    const reading = await ledgerError(read(directory, NOW, { repository }));
    expect(reading.code).toBe("request-invalid");
    expect(reading.message).toStartWith("repository: expected ");
    const replacing = await ledgerError(
      replace(directory, emptyReviewLedgerEntry(), entry(), { repository })
    );
    expect(replacing.code).toBe("request-invalid");
    expect(replacing.message).toStartWith("repository: expected ");
    expect(existsSync(directory)).toBe(false);
  }
);

test.each(BAD_LOCATIONS)(
  "$name is refused before anything is created",
  async ({ overrides }) => {
    const directory = state();
    const reading = await ledgerError(read(directory, NOW, overrides));
    expect(reading.code).toBe("request-invalid");
    const replacing = await ledgerError(
      replace(directory, emptyReviewLedgerEntry(), entry(), overrides)
    );
    expect(replacing.code).toBe("request-invalid");
    expect(existsSync(directory)).toBe(false);
    expect(existsSync("state")).toBe(false);
  }
);

/** An entry that tells one target's file from another's. */
const owned = (index: number): ReviewLedgerEntry =>
  entry({
    requiredReviewers: [{ id: index + 1, kind: "user", login: "reviewer" }],
  });

test("two repositories or two pull requests never share a file", async () => {
  const directory = state();
  const targets = [
    { pullRequest: 12, repository: "a-b/c" },
    { pullRequest: 12, repository: "a/b-c" },
    { pullRequest: 12, repository: "a.b/c" },
    { pullRequest: 12, repository: "a/b.c" },
    { pullRequest: 12, repository: "a_b/c" },
    { pullRequest: 12, repository: "a/b_c" },
    { pullRequest: 12, repository: "a/b" },
    { pullRequest: 1, repository: "a/b" },
    { pullRequest: 2, repository: "a/b1" },
    { pullRequest: 21, repository: "a/b" },
    { pullRequest: 1, repository: "a/b.json" },
    { pullRequest: 1, repository: "a/b.lock" },
  ];
  for (const [index, target] of targets.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- each write is checked against the ones before it
    const outcome = await replace(
      directory,
      emptyReviewLedgerEntry(),
      owned(index),
      target
    );
    expect(outcome).toBe("stored");
  }
  expect(names(directory)).toHaveLength(targets.length);
  expect(names(directory)).toContain("a-b+c+12.json");
  expect(names(directory)).toContain("a+b-c+12.json");
  for (const [index, target] of targets.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- kept in order for a clear failure
    const stored = await read(directory, NOW, target);
    expect(stored).toEqual(owned(index));
  }
});
