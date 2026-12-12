import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createFileAdmissionStore } from "../src/admission-attempt-store.ts";
import type { AdmissionAttempt } from "../src/admission-controller-types.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true }))
  );
});
const repository = "example/project";
const pullRequest = 12;
const subject = `${repository}#${pullRequest}`;
const initial: AdmissionAttempt = {
  base: "b".repeat(40),
  candidateHead: null,
  head: "a".repeat(40),
  mergeCommit: null,
  phase: "requesting",
  pullRequest,
  queueEntryId: null,
  repository,
  requestId: "01234567-0123-4123-8123-012345678901",
  requestedAt: "2026-12-09T20:00:00.000Z",
  schemaVersion: 1,
};
const setup = async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "forge-admission-store-")
  );
  roots.push(directory);
  await chmod(directory, 0o700);
  return {
    directory,
    file: path.join(directory, "example+project+12.json"),
    lock: path.join(directory, "example+project+12.lock"),
    withLock: createFileAdmissionStore({ directory, pullRequest, repository }),
  };
};

test("a restarted store recovers the intent persisted before a request", async () => {
  const store = await setup();
  await store.withLock(subject, async (journal) => {
    expect(await journal.read()).toBeNull();
    await journal.write(initial);
  });
  const recovered = createFileAdmissionStore({
    directory: store.directory,
    pullRequest,
    repository,
  });
  await recovered(subject, async (journal) => {
    expect(await journal.read()).toEqual(initial);
    await journal.write({
      ...initial,
      phase: "queued",
      queueEntryId: "MQE_receipt",
    });
  });
  expect(JSON.parse(await readFile(store.file, "utf-8")).phase).toBe("queued");
});

test("independent processes cannot overlap and a crashed holder requires operator recovery", async () => {
  const store = await setup();
  const moduleUrl = new URL(
    "../src/admission-attempt-store.ts",
    import.meta.url
  ).href;
  const script = `
    import { createFileAdmissionStore } from ${JSON.stringify(moduleUrl)};
    const lock = createFileAdmissionStore(${JSON.stringify({ directory: store.directory, pullRequest, repository })});
    await lock(${JSON.stringify(subject)}, async (journal) => {
      await journal.write(${JSON.stringify(initial)});
      console.log("persisted");
      await new Promise(() => setInterval(() => {}, 1000));
    });
  `;
  const child = Bun.spawn([process.execPath, "--eval", script], {
    stderr: "pipe",
    stdout: "pipe",
  });
  try {
    const output = child.stdout.getReader();
    const ready = await output.read();
    expect(new TextDecoder().decode(ready.value)).toContain("persisted");
    await expect(
      store.withLock(subject, () => Promise.resolve("overlap"))
    ).rejects.toMatchObject({ code: "busy" });
    child.kill("SIGKILL");
    await child.exited;
    await expect(
      store.withLock(subject, () => Promise.resolve("takeover"))
    ).rejects.toMatchObject({ code: "busy" });
    // The operator has confirmed the holder exited before removing its lock.
    await rm(store.lock);
    await store.withLock(subject, async (journal) => {
      expect(await journal.read()).toEqual(initial);
    });
    output.releaseLock();
  } finally {
    child.kill();
    await child.exited;
  }
}, 10_000);

test("corruption, symlinks and insecure modes block recovery instead of clearing intent", async () => {
  const store = await setup();
  await writeFile(store.file, "{", { mode: 0o600 });
  await expect(
    store.withLock(subject, (journal) => journal.read())
  ).rejects.toMatchObject({ code: "invalid" });
  await rm(store.file);
  const outside = path.join(store.directory, "outside");
  await writeFile(outside, JSON.stringify(initial), { mode: 0o600 });
  await symlink(outside, store.file);
  await expect(
    store.withLock(subject, (journal) => journal.read())
  ).rejects.toMatchObject({ code: "unavailable" });
  await rm(store.file);
  await writeFile(store.file, JSON.stringify(initial), { mode: 0o644 });
  await chmod(store.file, 0o644);
  await expect(
    store.withLock(subject, (journal) => journal.read())
  ).rejects.toMatchObject({ code: "invalid" });
});

test("the protected directory and immutable attempt scope are required", async () => {
  const store = await setup();
  await expect(
    store.withLock("example/project#13", () => Promise.resolve("wrong subject"))
  ).rejects.toMatchObject({ code: "invalid" });
  await store.withLock(subject, async (journal) => {
    await journal.write(initial);
    await expect(
      journal.write({ ...initial, head: "c".repeat(40) })
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      journal.write({ ...initial, phase: "landed" })
    ).rejects.toMatchObject({ code: "invalid" });
  });
  await chmod(store.directory, 0o755);
  await expect(
    store.withLock(subject, () => Promise.resolve("open directory"))
  ).rejects.toMatchObject({ code: "unavailable" });
});

test("pre-release records and unacknowledged entries fail closed", async () => {
  const store = await setup();
  const { queueEntryId: _queueEntryId, ...historical } = initial;
  await writeFile(store.file, JSON.stringify(historical), { mode: 0o600 });
  await expect(
    store.withLock(subject, (journal) => journal.read())
  ).rejects.toMatchObject({ code: "invalid" });
  await rm(store.file);
  await store.withLock(subject, async (journal) => {
    await expect(
      journal.write({ ...initial, phase: "acknowledged" })
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      journal.write({ ...initial, queueEntryId: "MQE_foreign" })
    ).rejects.toMatchObject({ code: "invalid" });
    const acknowledged = {
      ...initial,
      phase: "acknowledged" as const,
      queueEntryId: "MQE_receipt",
    };
    await journal.write(acknowledged);
    await expect(
      journal.write({ ...acknowledged, queueEntryId: "MQE_replacement" })
    ).rejects.toMatchObject({ code: "invalid" });
    await journal.write({ ...acknowledged, phase: "queued" });
    const queued = await journal.read();
    expect(queued?.queueEntryId).toBe("MQE_receipt");
  });
});

test("the generated commit binding survives restart and cannot be replaced", async () => {
  const store = await setup();
  const candidateHead = "c".repeat(40);
  const queued: AdmissionAttempt = {
    ...initial,
    candidateHead,
    phase: "queued",
    queueEntryId: "MQE_receipt",
  };
  await store.withLock(subject, async (journal) => {
    await journal.write({
      ...initial,
      phase: "acknowledged",
      queueEntryId: "MQE_receipt",
    });
    await journal.write(queued);
    await expect(
      journal.write({ ...queued, candidateHead: "d".repeat(40) })
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      journal.write({ ...queued, candidateHead: null })
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      journal.write({ ...queued, mergeCommit: "d".repeat(40), phase: "landed" })
    ).rejects.toMatchObject({ code: "invalid" });
  });
  const recovered = createFileAdmissionStore({
    directory: store.directory,
    pullRequest,
    repository,
  });
  await recovered(subject, async (journal) => {
    expect(await journal.read()).toEqual(queued);
    await journal.write({
      ...queued,
      mergeCommit: candidateHead,
      phase: "landed",
    });
  });
});

test("candidate bindings require an acknowledged entry and the current record schema", async () => {
  const store = await setup();
  await store.withLock(subject, async (journal) => {
    await expect(
      journal.write({ ...initial, candidateHead: "c".repeat(40) })
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      journal.write({
        ...initial,
        candidateHead: "malformed",
        phase: "queued",
        queueEntryId: "MQE_receipt",
      })
    ).rejects.toMatchObject({ code: "invalid" });
  });
  const { candidateHead: _candidateHead, ...historical } = initial;
  await writeFile(store.file, JSON.stringify(historical), { mode: 0o600 });
  await expect(
    store.withLock(subject, (journal) => journal.read())
  ).rejects.toMatchObject({ code: "invalid" });
});

test("only a provably unsent attempt can be superseded by fresh requesting intent", async () => {
  const store = await setup();
  const replacement = {
    ...initial,
    head: "d".repeat(40),
    requestId: "11234567-0123-4123-8123-012345678901",
  };
  await store.withLock(subject, async (journal) => {
    await expect(
      journal.write({ ...initial, phase: "unsent" })
    ).rejects.toMatchObject({ code: "invalid" });
    await journal.write(initial);
    await expect(journal.write(replacement)).rejects.toMatchObject({
      code: "invalid",
    });
    await journal.write({ ...initial, phase: "unsent" });
  });
  await store.withLock(subject, async (journal) => {
    const previous = await journal.read();
    expect(previous?.phase).toBe("unsent");
    await expect(
      journal.write({
        ...initial,
        phase: "queued",
        queueEntryId: "MQE_replacement",
      })
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(journal.write(initial)).rejects.toMatchObject({
      code: "invalid",
    });
    await journal.write(replacement);
    expect(await journal.read()).toEqual(replacement);
    await journal.write({ ...replacement, phase: "uncertain" });
    await expect(
      journal.write({ ...replacement, phase: "unsent" })
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      journal.write({ ...replacement, requestId: initial.requestId })
    ).rejects.toMatchObject({ code: "invalid" });
  });
});
