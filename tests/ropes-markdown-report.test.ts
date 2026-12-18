import { expect, test } from "bun:test";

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
