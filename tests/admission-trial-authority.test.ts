import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  readTrialReview,
  readTrialStack,
} from "../src/admission-trial-authority.ts";
import { digest } from "../src/check-config.ts";

test("protected permit binds repository, PR, review, expiry and exact bytes", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "forge-trial-"));
  try {
    const file = path.join(directory, "permit");
    const review = {
      base: "b".repeat(40),
      complete: true,
      head: "a".repeat(40),
      independent: true,
      reference: "verified report",
      verdict: "passed" as const,
    };
    const now = Date.now();
    const permit = {
      expiresAt: new Date(now + 1000).toISOString(),
      pullRequest: 123,
      repository: "outfitter-dev/forge",
      review,
      schemaVersion: 1,
    };
    const bytes = JSON.stringify(permit);
    await writeFile(file, bytes);
    const read = (subject = 123, time = now, hash = digest(bytes)) =>
      readTrialReview(subject, file, hash, time);
    expect(await read()).toEqual(review);
    expect(await read(124)).toBeNull();
    expect(await read(123, now + 1000)).toBeNull();
    expect(await read(123, now, "0".repeat(64))).toBeNull();
    await Promise.all(
      [
        { ...permit, repository: "different/forge" },
        { ...permit, review: { ...review, independent: false } },
        { ...permit, review: { ...review, verdict: "failed" } },
      ].map(async (invalid, index) => {
        const changed = JSON.stringify(invalid);
        const invalidFile = path.join(directory, String(index));
        await writeFile(invalidFile, changed);
        expect(
          await readTrialReview(123, invalidFile, digest(changed), now)
        ).toBeNull();
      })
    );
    const link = path.join(directory, "alias");
    await writeFile(file, bytes);
    await symlink(file, link);
    expect(await readTrialReview(123, link, digest(bytes), now)).toBeNull();
    await rm(file);
    expect(await read()).toBeNull();
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

const NOT_UTC_INSTANTS = [
  "2099",
  "2099-12-25",
  "2099-12-25T12:00:00",
  "2099-12-25 12:00",
  "Dec 25 2099 12:00",
  "2099-12-25T12:00:00+02:00",
  "2099-02-30T12:00:00Z",
];

test.each(NOT_UTC_INSTANTS)(
  "an expiry written as %s is not a UTC instant and grants nothing",
  async (expiresAt) => {
    const directory = await mkdtemp(path.join(tmpdir(), "forge-trial-utc-"));
    try {
      const review = {
        base: "b".repeat(40),
        complete: true,
        head: "a".repeat(40),
        independent: true,
        reference: "verified report",
        verdict: "passed" as const,
      };
      const now = Date.parse("2026-12-25T15:00:00Z");
      const write = async (name: string, value: Record<string, unknown>) => {
        const file = path.join(directory, name);
        const bytes = JSON.stringify(value);
        await writeFile(file, bytes);
        return { file, hash: digest(bytes) };
      };
      const permit = {
        pullRequest: 123,
        repository: "outfitter-dev/forge",
        review,
        schemaVersion: 1,
      };
      const stack = {
        layers: [
          {
            expectedBase: review.base,
            expectedBaseRef: "main",
            expectedHead: review.head,
            pullRequest: 123,
            review,
          },
        ],
        repository: "outfitter-dev/forge",
        schemaVersion: 1,
      };
      const utc = "2099-12-25T12:00:00Z";
      const goodPermit = await write("permit-utc", {
        ...permit,
        expiresAt: utc,
      });
      const goodStack = await write("stack-utc", { ...stack, expiresAt: utc });
      expect(
        await readTrialReview(123, goodPermit.file, goodPermit.hash, now)
      ).toEqual(review);
      expect(
        await readTrialStack(goodStack.file, goodStack.hash, now)
      ).not.toBeNull();
      const badPermit = await write("permit", { ...permit, expiresAt });
      const badStack = await write("stack", { ...stack, expiresAt });
      expect(
        await readTrialReview(123, badPermit.file, badPermit.hash, now)
      ).toBeNull();
      expect(
        await readTrialStack(badStack.file, badStack.hash, now)
      ).toBeNull();
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  }
);
