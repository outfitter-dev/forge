import { expect, test } from "bun:test";

import pilot from "../examples/checks/forge-linux-v2.json";
import { parseProjectConfig, selectCheck } from "../src/check-config.ts";
import { expectUnknown } from "./expect-unknown.ts";

const declaration = () => structuredClone(pilot);

test("v1 retains its legacy identifiers, argv and single-check selection", () => {
  const input = {
    check: { command: ["bun", "", "$literal"], id: "legacy/check" },
    repository: "legacy-label",
    schemaVersion: 1,
  };
  const config = parseProjectConfig(input);
  expectUnknown(config).toEqual(input);
  expect(selectCheck(config)).toEqual(input.check);
  expect(selectCheck(config, "legacy/check")).toEqual(input.check);
  expect(() => selectCheck(config, "missing")).toThrow("check-id-not-found");
});

test("v2 retains both Linux declarations and selects exactly one explicit ID", () => {
  const config = parseProjectConfig(declaration());
  expectUnknown(config).toEqual(pilot);
  expectUnknown(selectCheck(config, "typecheck")).toEqual(pilot.checks[0]);
  expectUnknown(selectCheck(config, "test")).toEqual(pilot.checks[1]);
  expect(() => selectCheck(config)).toThrow("check-selection-required");
  expect(() => selectCheck(config, "missing")).toThrow("check-id-not-found");
});

test("a v2 singleton can use the existing no-selector entry point", () => {
  const value = declaration();
  value.checks = value.checks.slice(0, 1);
  expectUnknown(selectCheck(parseProjectConfig(value))).toEqual(
    value.checks[0]
  );
});

test.each([
  { checks: [], repository: "owner/repo", schemaVersion: 2 },
  { ...pilot, check: { command: ["true"], id: "check" } },
  { ...pilot, schemaVersion: 3 },
  { ...pilot, repository: "missing-owner" },
  { ...pilot, checks: [...pilot.checks, ...pilot.checks] },
  {
    ...pilot,
    checks: Array.from({ length: 65 }, (_, i) => ({
      ...pilot.checks[0],
      id: `id-${i}`,
    })),
  },
  { ...pilot, queue: "forge-pr" },
])("invalid declaration stays rejected: %j", (value) => {
  expect(() => parseProjectConfig(value)).toThrow(
    "Invalid project configuration"
  );
});

test.each([
  { id: "" },
  { id: "x".repeat(201) },
  { id: "../task" },
  { command: [] },
  { command: [""] },
  { command: ["bun", "\0"] },
  { command: ["bun", "x".repeat(8193)] },
  { command: Array.from({ length: 129 }, () => "arg") },
  { queue: "forge-pr" },
  { launcher: "/bin/sh" },
  { workflow: "ci.yml" },
  { requires: undefined },
  { requires: { arch: "x64", os: "windows", toolchains: ["bun"] } },
  { requires: { arch: "amd64", os: "linux", toolchains: ["bun"] } },
  { requires: { arch: "x64", os: "linux", toolchains: ["bun", "bun"] } },
  { requires: { arch: "x64", os: "linux", toolchains: ["bun@1.4.4"] } },
  {
    requires: {
      arch: "x64",
      os: "linux",
      toolchains: ["https://tools.invalid/bun"],
    },
  },
  { requires: { arch: "x64", os: "linux", toolchains: ["node"] } },
  {
    requires: {
      arch: "x64",
      fallback: ["hosted"],
      os: "linux",
      toolchains: ["bun"],
    },
  },
])("invalid check or infrastructure selector stays rejected: %j", (patch) => {
  const value = { ...pilot, checks: [{ ...pilot.checks[0], ...patch }] };
  expect(() => parseProjectConfig(value)).toThrow(
    "Invalid project configuration"
  );
});

test("accepted native requirements and an empty additional toolchain set are explicit", () => {
  const value = {
    ...pilot,
    checks: [
      {
        ...pilot.checks[0],
        requires: { arch: "arm64", os: "darwin", toolchains: [] },
      },
    ],
  };
  expectUnknown(parseProjectConfig(value)).toEqual(value);
});

test("parser output does not alias mutable caller arrays", () => {
  const value = declaration();
  const config = parseProjectConfig(value);
  const [first] = value.checks;
  if (first === undefined) {
    throw new Error("Fixture check is missing");
  }
  first.command.push("changed");
  first.requires.toolchains.push("bun");
  expectUnknown(config).toEqual(pilot);
});

test("size limits accept their boundary without changing argv", () => {
  const value = declaration();
  const [first] = value.checks;
  if (first === undefined) {
    throw new Error("Missing fixture check");
  }
  const maximum = {
    ...first,
    command: [
      "bun",
      ...Array.from({ length: 126 }, () => ""),
      "x".repeat(8192),
    ],
    id: "x".repeat(200),
  };
  expectUnknown(parseProjectConfig({ ...value, checks: [maximum] })).toEqual({
    ...value,
    checks: [maximum],
  });
  const checks = Array.from({ length: 64 }, (_, index) => ({
    ...first,
    id: `check-${index}`,
  }));
  expectUnknown(parseProjectConfig({ ...value, checks })).toEqual({
    ...value,
    checks,
  });
});

test.each(["checks", "command", "toolchains"])(
  "the pure JSON boundary rejects sparse %s arrays",
  (field) => {
    const value = declaration();
    const [first] = value.checks;
    if (first === undefined) {
      throw new Error("Missing fixture check");
    }
    const sparse: unknown[] = [];
    sparse.length = 1;
    const input =
      field === "checks"
        ? { ...value, checks: sparse }
        : {
            ...value,
            checks: [
              field === "command"
                ? { ...first, command: sparse }
                : {
                    ...first,
                    requires: { ...first.requires, toolchains: sparse },
                  },
            ],
          };
    expect(() => parseProjectConfig(input)).toThrow(
      "Invalid project configuration"
    );
  }
);
