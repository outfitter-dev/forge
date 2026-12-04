import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ReleaseAuthorization } from "../src/index.ts";
import {
  claimAndRecordReleaseAuthorization,
  readReleaseLedger,
  ReleaseLedgerError,
} from "../src/release-ledger-store.ts";

const now = "2026-12-04T12:00:00Z";
const authorization: ReleaseAuthorization = {
  expiresAt: "2026-12-04T13:00:00Z",
  integrity: `sha512-${createHash("sha512").update("canary").digest("base64")}`,
  packageName: "@example/canary",
  publisher: {
    dispatcher: "example-forge[bot]",
    environment: "npm-forge",
    repository: "example/forge",
    workflowPath: ".github/workflows/npm-publish.yml",
    workflowSha: "b".repeat(40),
  },
  releaseId: "canary-0.0.1",
  sourceRepository: "example/forge",
  sourceSha: "a".repeat(40),
  tag: "latest",
  version: "0.0.1",
};

let root = "";
let directory = "";
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "forge-release-ledger-"));
  directory = path.join(root, "state");
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

const code = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error instanceof ReleaseLedgerError ? error.code : "other";
  }
  return "none";
};

describe("release ledger store", () => {
  test("a missing ledger is empty and reading creates nothing", async () => {
    expect(await readReleaseLedger(directory)).toEqual([]);
    expect(await code(readFile(directory))).toBe("other");
  });

  test("records a claim and refuses the same authorization again", async () => {
    const first = await claimAndRecordReleaseAuthorization(
      directory,
      authorization,
      now
    );
    expect(first.decision).toBe("claim");
    expect(await readReleaseLedger(directory)).toEqual([
      { digest: first.digest ?? "", releaseId: "canary-0.0.1" },
    ]);
    expect(
      await claimAndRecordReleaseAuthorization(directory, authorization, now)
    ).toMatchObject({ decision: "refuse", reason: "replayed" });
    expect(
      await claimAndRecordReleaseAuthorization(
        directory,
        { ...authorization, version: "0.0.2" },
        now
      )
    ).toMatchObject({ decision: "refuse", reason: "release-id-reused" });
    expect(await readReleaseLedger(directory)).toHaveLength(1);
  });

  test("a refused claim writes nothing", async () => {
    expect(
      await claimAndRecordReleaseAuthorization(
        directory,
        authorization,
        "2026-12-04T13:00:00Z"
      )
    ).toMatchObject({ decision: "refuse", reason: "expired" });
    expect(await readReleaseLedger(directory)).toEqual([]);
  });

  test("racing claims of one authorization record it once", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        claimAndRecordReleaseAuthorization(directory, authorization, now)
      )
    );
    const claims = results.filter(
      (result) =>
        result.status === "fulfilled" && result.value.decision === "claim"
    );
    expect(claims).toHaveLength(1);
    for (const result of results) {
      if (result.status === "rejected") {
        expect(result.reason).toMatchObject({ code: "ledger-busy" });
      }
    }
    expect(await readReleaseLedger(directory)).toHaveLength(1);
  });

  test("writes the ledger owner-only and removes its own lock", async () => {
    await claimAndRecordReleaseAuthorization(directory, authorization, now);
    const { mode } = await stat(path.join(directory, "release-ledger.json"));
    expect(mode % 0o1000).toBe(0o600);
    expect(
      await code(readFile(path.join(directory, "release-ledger.lock")))
    ).toBe("other");
  });

  test("refuses a state directory other users can enter", async () => {
    await mkdir(directory);
    // Set after creating, so the umask can't hide the group and other bits.
    await chmod(directory, 0o755);
    expect(
      await code(
        claimAndRecordReleaseAuthorization(directory, authorization, now)
      )
    ).toBe("ledger-unavailable");
    expect(await readReleaseLedger(directory)).toEqual([]);
  });

  test("a full ledger refuses a new claim and stays readable", async () => {
    await mkdir(directory, { mode: 0o700 });
    const entries = Array.from({ length: 10_000 }, (_, index) => ({
      digest: `sha256-${createHash("sha256").update(String(index)).digest("hex")}`,
      releaseId: `old-${index}`,
    }));
    await writeFile(
      path.join(directory, "release-ledger.json"),
      JSON.stringify({ entries, schemaVersion: 1 })
    );
    expect(
      await code(
        claimAndRecordReleaseAuthorization(directory, authorization, now)
      )
    ).toBe("ledger-full");
    expect(await readReleaseLedger(directory)).toHaveLength(10_000);
  });

  test("a held lock refuses as busy and leaves the ledger alone", async () => {
    await claimAndRecordReleaseAuthorization(directory, authorization, now);
    await writeFile(path.join(directory, "release-ledger.lock"), "");
    expect(
      await code(
        claimAndRecordReleaseAuthorization(
          directory,
          { ...authorization, releaseId: "canary-0.0.2", version: "0.0.2" },
          now
        )
      )
    ).toBe("ledger-busy");
    expect(await readReleaseLedger(directory)).toHaveLength(1);
    expect(
      await readFile(path.join(directory, "release-ledger.lock"), "utf-8")
    ).toBe("");
  });

  test.each([
    ["not JSON", "{"],
    ["the wrong shape", JSON.stringify({ entries: [] })],
    ["an unknown version", JSON.stringify({ entries: [], schemaVersion: 2 })],
    [
      "a malformed entry",
      JSON.stringify({
        entries: [{ digest: "x", releaseId: "y" }],
        schemaVersion: 1,
      }),
    ],
  ])(
    "refuses a ledger that is %s, never treating it as empty",
    async (_name, text) => {
      await claimAndRecordReleaseAuthorization(directory, authorization, now);
      await writeFile(path.join(directory, "release-ledger.json"), text);
      expect(await code(readReleaseLedger(directory))).toBe("ledger-invalid");
      expect(
        await code(
          claimAndRecordReleaseAuthorization(directory, authorization, now)
        )
      ).toBe("ledger-invalid");
    }
  );

  test("refuses a symlinked ledger or state directory", async () => {
    await claimAndRecordReleaseAuthorization(directory, authorization, now);
    const elsewhere = path.join(root, "elsewhere.json");
    await writeFile(
      elsewhere,
      JSON.stringify({ entries: [], schemaVersion: 1 })
    );
    await rm(path.join(directory, "release-ledger.json"));
    await symlink(elsewhere, path.join(directory, "release-ledger.json"));
    expect(await code(readReleaseLedger(directory))).toBe("ledger-unavailable");
    const linked = path.join(root, "linked");
    await symlink(directory, linked);
    expect(await code(readReleaseLedger(linked))).toBe("ledger-unavailable");
  });

  test("refuses a relative directory", async () => {
    expect(await code(readReleaseLedger("state"))).toBe("request-invalid");
  });
});
