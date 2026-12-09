import { afterEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { runCheck } from "../src/run-check.ts";
import { fixture, gitFixture } from "./check-fixtures.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

test.each(["directory", "link"])(
  "permits only independently named dependencies (%s) among ignored inputs",
  async (kind) => {
    const root = fixture();
    const dependencies =
      kind === "link"
        ? mkdtempSync(path.join(tmpdir(), "forge-dependencies-"))
        : path.join(root, "node_modules");
    const recordingRoot = mkdtempSync(path.join(tmpdir(), "forge-recording-"));
    roots.push(root, dependencies, recordingRoot);
    writeFileSync(path.join(root, ".gitignore"), "ignored\nnode_modules\n");
    gitFixture(root, "add", ".gitignore");
    gitFixture(root, "commit", "-qm", "declare installed dependencies");
    const head = gitFixture(root, "rev-parse", "HEAD");
    if (kind === "link") {
      symlinkSync(dependencies, path.join(root, "node_modules"));
    } else {
      mkdirSync(dependencies);
      writeFileSync(path.join(dependencies, "package.json"), "{}");
    }
    const admission = {
      dependencyDirectory: dependencies,
      head,
      recordingRoot,
      repository: "example/project",
      toolPath: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    };
    const passed = await runCheck(
      root,
      path.join(root, "forge.json"),
      head,
      admission
    );
    expect(passed.diagnostic).toBe("command-passed");
    expect(passed.outcome).toBe("passed");
    expect(passed.evidence).toBe("stable");
    writeFileSync(path.join(root, "ignored"), "unadmitted source input");
    const refused = await runCheck(
      root,
      path.join(root, "forge.json"),
      head,
      admission
    );
    expect(refused.admission).toBe("not-started");
    expect(refused.diagnostic).toBe("project-admission-mismatch");
  }
);

test("the trusted parent dispatches checkout tools and the original command through its launcher", async () => {
  const root = fixture("process.exit(0)");
  const protectedRoot = mkdtempSync(path.join(tmpdir(), "forge-protected-"));
  roots.push(root, protectedRoot);
  const calls = path.join(protectedRoot, "calls");
  const launcher = path.join(protectedRoot, "launcher");
  writeFileSync(
    launcher,
    `#!/bin/sh\nprintf '%s\\n' "$1" >> '${calls}'\nexec "$@"\n`,
    { mode: 0o755 }
  );
  const head = gitFixture(root, "rev-parse", "HEAD");
  const result = await runCheck(root, path.join(root, "forge.json"), head, {
    head,
    launcher,
    recordingRoot: protectedRoot,
    repository: "example/project",
    toolPath: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
  });
  expect(result.outcome).toBe("passed");
  expect(result.evidence).toBe("stable");
  expect(result.sourceBefore?.head).toBe(head);
  expect(result.recording.path?.startsWith(`${protectedRoot}/`)).toBe(true);
  expect(
    JSON.parse(readFileSync(result.recording.path ?? "", "utf-8"))
  ).toEqual(result);
  const invoked = readFileSync(calls, "utf-8").trim().split("\n");
  expect(
    invoked.filter((command) => command === "/usr/bin/git").length
  ).toBeGreaterThan(10);
  expect(invoked).toContain(process.execPath);
  expect(result.check?.commandDigest).toBeDefined();
});
