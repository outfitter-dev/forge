import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { checkReport } from "../src/ropes-check-report.ts";

const result = (status = "passed") => ({
  outcome: status === "passed" ? "clean" : "incomplete",
  plan: {
    batches: [],
    paths: [],
    root: "/fixture",
    schemaVersion: 8,
    selection: { kind: "workspace" },
  },
  schemaVersion: 8,
  steps: [{ adapter: "oxlint", findings: [], path: "src/a.ts", status }],
});

test("reports actual clean and incomplete adapter outcomes, not just the plan", () => {
  expect(checkReport(JSON.stringify(result()))).toContain(
    'adapter="oxlint passed" steps=1'
  );
  expect(checkReport(JSON.stringify(result("incomplete")))).toContain(
    'adapter="oxlint incomplete" steps=1'
  );
  expect(checkReport(JSON.stringify({ ...result(), steps: [] }))).not.toContain(
    'adapter="oxlint passed"'
  );
});

test("rejects unusable protocol instead of inventing adapter success", () => {
  for (const input of [
    "",
    "native output",
    "{}",
    JSON.stringify({ ...result(), schemaVersion: 999 }),
  ]) {
    expect(() => checkReport(input)).toThrow();
  }
});

for (const code of [0, 1, 2, 127, 143]) {
  test(`report pipeline preserves native scan exit ${code}`, () => {
    const root = mkdtempSync(path.join(tmpdir(), "forge-ropes-exit-"));
    try {
      symlinkSync(process.execPath, path.join(root, "bun"));
      if (code !== 127) {
        const script =
          code === 143
            ? "kill -TERM $$"
            : `printf '%s' '${JSON.stringify(result())}'; exit ${code}`;
        writeFileSync(path.join(root, "rope"), `#!/bin/bash\n${script}\n`);
        chmodSync(path.join(root, "rope"), 0o755);
      }
      const child = Bun.spawnSync(
        [
          "/bin/bash",
          path.join(import.meta.dir, "../scripts/rope-check.sh"),
          "src",
        ],
        {
          env: { ...process.env, PATH: `${root}:/usr/bin:/bin` },
          stderr: "pipe",
          stdout: "pipe",
        }
      );
      expect(child.exitCode).toBe(code);
      expect(child.stdout.toString()).toContain(
        `scan_exit=${code} report_exit=${code === 127 || code === 143 ? 2 : 0}`
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
}

test("a reporter error stays visible without changing a successful native scan", () => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-ropes-invalid-"));
  try {
    symlinkSync(process.execPath, path.join(root, "bun"));
    writeFileSync(
      path.join(root, "rope"),
      "#!/bin/bash\nprintf 'invalid'; exit 0\n"
    );
    chmodSync(path.join(root, "rope"), 0o755);
    const child = Bun.spawnSync(
      ["/bin/bash", path.join(import.meta.dir, "../scripts/rope-check.sh")],
      {
        env: { ...process.env, PATH: `${root}:/usr/bin:/bin` },
        stderr: "pipe",
        stdout: "pipe",
      }
    );
    expect(child.exitCode).toBe(0);
    expect(child.stdout.toString()).toContain("scan_exit=0 report_exit=2");
    expect(child.stderr.toString()).toContain("malformed JSON");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("runs the original scan once with unchanged path arguments and JSON transport", () => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-ropes-argv-"));
  try {
    symlinkSync(process.execPath, path.join(root, "bun"));
    writeFileSync(
      path.join(root, "rope"),
      `#!/bin/bash\nprintf '%s\\n' "$@" >> "$CAPTURE"\nprintf '%s' '${JSON.stringify(result())}'\n`
    );
    chmodSync(path.join(root, "rope"), 0o755);
    const capture = path.join(root, "args");
    const child = Bun.spawnSync(
      [
        "/bin/bash",
        path.join(import.meta.dir, "../scripts/rope-check.sh"),
        "src",
        "path with spaces",
      ],
      {
        env: {
          ...process.env,
          CAPTURE: capture,
          PATH: `${root}:/usr/bin:/bin`,
        },
        stderr: "pipe",
        stdout: "pipe",
      }
    );
    expect(child.exitCode).toBe(0);
    expect(readFileSync(capture, "utf-8")).toBe(
      "check\nsrc\npath with spaces\n--json\n"
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("resolves mise-installed rumdl and lychee onto PATH when missing", () => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-ropes-mise-"));
  const miseBin = path.join(root, "mise-tools");
  try {
    symlinkSync(process.execPath, path.join(root, "bun"));
    writeFileSync(
      path.join(root, "mise"),
      `#!/bin/bash\nprintf '%s\\n' "$@" >> "$MISE_ARGS"\nprintf '%s\\n' "${miseBin}"\n`
    );
    chmodSync(path.join(root, "mise"), 0o755);
    writeFileSync(
      path.join(root, "rope"),
      `#!/bin/bash\nprintf '%s' "$PATH" > "$ROPE_PATH"\nprintf '%s' '${JSON.stringify(result())}'\n`
    );
    chmodSync(path.join(root, "rope"), 0o755);
    const miseArgs = path.join(root, "mise-args");
    const ropePath = path.join(root, "rope-path");
    const child = Bun.spawnSync(
      ["/bin/bash", path.join(import.meta.dir, "../scripts/rope-check.sh")],
      {
        env: {
          ...process.env,
          MISE_ARGS: miseArgs,
          PATH: `${root}:/usr/bin:/bin`,
          ROPE_PATH: ropePath,
        },
        stderr: "pipe",
        stdout: "pipe",
      }
    );
    expect(child.exitCode).toBe(0);
    expect(readFileSync(miseArgs, "utf-8")).toBe(
      `-C\n${path.resolve(import.meta.dir, "..")}\nbin-paths\nrumdl\nlychee\n`
    );
    expect(readFileSync(ropePath, "utf-8").split(":")).toContain(miseBin);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
