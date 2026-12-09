import { expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { markdownReport } from "../src/ropes-markdown-report.ts";

const plan = {
  batches: [],
  paths: [],
  root: "/fixture",
  schemaVersion: 8,
  selection: { kind: "workspace" },
};

const frame = {
  outcome: "clean",
  plan,
  schemaVersion: 8,
  steps: [],
};

test("renders a validated Ropes result with its outcome and exit", () => {
  expect(markdownReport(JSON.stringify(frame), 0)).toContain(
    "Clean. Exit code 0."
  );
});

test("renders all finding locations in verbose mode without truncating past five per rule", () => {
  const sixFindings = Array.from({ length: 6 }, (_, index) => ({
    fixable: false,
    message: `Finding ${index + 1}`,
    path: "README.md",
    range: { start: { column: 1, line: index + 10 } },
    rule: "MD022",
    severity: "error",
    source: "rumdl",
  }));
  const crowded = {
    ...frame,
    outcome: "findings",
    steps: [
      {
        adapter: "rumdl",
        findings: sixFindings,
        path: "README.md",
        status: "findings",
      },
    ],
  };
  const rendered = markdownReport(JSON.stringify(crowded), 1);
  for (let index = 0; index < 6; index += 1) {
    expect(rendered).toContain(`${index + 10}:1`);
    expect(rendered).toContain(`Finding ${index + 1}`);
  }
  expect(rendered).not.toContain("--verbose");
});

test("decodes schema-8 wire-normalized results with passed batch summaries and rejects malformed wire indices", () => {
  const wireClean = {
    outcome: "clean",
    passed: [{ batch: 0 }],
    plan: {
      batches: [
        {
          adapter: "rumdl",
          package: ".",
          paths: ["README.md"],
          tool: "rumdl",
          versionRange: "0.3.5",
          writes: true,
        },
      ],
      paths: [{ path: "README.md", profile: 0 }],
      policies: [
        [
          {
            key: "markdown.enabled",
            source: { kind: "default" },
            value: true,
          },
        ],
      ],
      profiles: [{ package: ".", policy: 0, steps: 0 }],
      root: "/fixture",
      schemaVersion: 8,
      selection: { kind: "workspace" },
      stepProfiles: [
        [
          {
            adapter: "rumdl",
            tool: "rumdl",
            versionRange: "0.3.5",
            writes: true,
          },
        ],
      ],
    },
    schemaVersion: 8,
    steps: [],
  };
  expect(markdownReport(JSON.stringify(wireClean), 0)).toContain(
    "Clean. Exit code 0."
  );

  const malformedWire = {
    ...wireClean,
    plan: {
      ...wireClean.plan,
      paths: [{ path: "README.md", profile: 99 }],
    },
  };
  expect(() => markdownReport(JSON.stringify(malformedWire), 0)).toThrow(
    "invalid check result"
  );
});

test("keeps a valid nonpassing outcome visible after validation", () => {
  const incomplete = {
    ...frame,
    outcome: "incomplete",
    steps: [
      {
        adapter: "rumdl",
        findings: [],
        path: "README.md",
        reason: "rumdl is not on PATH",
        status: "incomplete",
      },
    ],
  };
  expect(markdownReport(JSON.stringify(incomplete), 2)).toContain(
    "incomplete  rumdl: rumdl is not on PATH"
  );
});

test("rejects unknown versions, malformed input, and exit mismatches", () => {
  expect(() =>
    markdownReport(JSON.stringify({ ...frame, schemaVersion: 999 }), 0)
  ).toThrow("unsupported result schema version");
  expect(() =>
    markdownReport(JSON.stringify({ ...frame, schemaVersion: 6 }), 0)
  ).toThrow("unsupported result schema version");
  expect(() => markdownReport("native output", 0)).toThrow("malformed JSON");
  expect(() => markdownReport(JSON.stringify({ schemaVersion: 8 }), 0)).toThrow(
    "invalid check result"
  );
  expect(() => markdownReport(JSON.stringify(frame), 1)).toThrow(
    "exit code disagrees"
  );
});

test("the report command preserves a finding exit and surfaces an empty result", () => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-ropes-report-"));
  const source = path.join(import.meta.dir, "..");
  const entry = path.join("src", "ropes-markdown-report.ts");
  try {
    mkdirSync(path.join(root, "src"));
    copyFileSync(path.join(source, entry), path.join(root, entry));
    copyFileSync(
      path.join(source, "src/ropes-result.ts"),
      path.join(root, "src/ropes-result.ts")
    );
    symlinkSync(
      path.join(source, "node_modules"),
      path.join(root, "node_modules")
    );
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { "ropes:markdown": "bun fixture.ts" } })
    );
    const run = (program: string) => {
      writeFileSync(path.join(root, "fixture.ts"), program);
      return Bun.spawnSync([process.execPath, entry], {
        cwd: root,
        env: { PATH: process.env.PATH },
      });
    };

    const findings = {
      ...frame,
      outcome: "findings",
      steps: [
        {
          adapter: "rumdl",
          findings: [],
          path: "README.md",
          status: "findings",
        },
      ],
    };
    const finding = run(
      `console.log(JSON.stringify(${JSON.stringify(findings)})); process.exitCode = 1;`
    );
    expect(finding.exitCode).toBe(1);
    expect(finding.stdout.toString()).toContain(
      "Findings remain. Exit code 1."
    );

    const missing = run(
      'console.error("fixture setup failed"); process.exitCode = 2;'
    );
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr.toString()).toContain("fixture setup failed");
    expect(missing.stderr.toString()).toContain("without a check result");
    expect(missing.stdout.toString()).toBe("");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
