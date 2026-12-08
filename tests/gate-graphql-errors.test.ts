import { expect, test } from "bun:test";

import {
  GitHubAppError,
  readMergeQueue,
} from "../src/gate-service/github-app.ts";
import { graphQLErrorDiagnostics } from "../src/gate-service/graphql-errors.ts";

const singletonRules = [
  {
    parameters: { max_entries_to_build: 1, max_entries_to_merge: 1 },
    type: "merge_queue",
  },
];
const queueRead = (body: unknown, rules: unknown = singletonRules) =>
  readMergeQueue(
    (input) =>
      Promise.resolve(
        Response.json(input.includes("/rules/branches/main?") ? rules : body)
      ),
    "fixture-installation-token",
    "outfitter-dev/forge"
  );

test("HTTP 200 GraphQL rejection stays failed and identifies static authorization path", async () => {
  const error = await queueRead({
    data: { repository: { mergeQueue: null } },
    errors: [
      {
        extensions: { code: "FORBIDDEN" },
        message: "runtime-credential-value",
        path: [
          "repository",
          "mergeQueue",
          "entries",
          "nodes",
          19,
          "headCommit",
        ],
        type: "FORBIDDEN",
      },
    ],
  }).catch((error_: unknown) => error_);
  expect(error).toBeInstanceOf(GitHubAppError);
  expect(String(error)).toContain("merge queue read failed with 200");
  expect(String(error)).toContain('"type":"FORBIDDEN"');
  expect(String(error)).toContain('"code":"FORBIDDEN"');
  expect(String(error)).toContain(
    '"path":["repository","mergeQueue","entries","nodes","[]","headCommit"]'
  );
  expect(String(error)).not.toContain("runtime-credential-value");
  expect(String(error)).not.toContain("fixture-installation-token");
});

test("diagnostics redact unknown values and never retain upstream message or extensions", () => {
  const diagnostics = graphQLErrorDiagnostics([
    {
      code: "runtime-credential-value",
      extensions: { detail: "runtime-credential-value" },
      message: "runtime-credential-value",
      path: [
        "repository",
        "runtime-credential-value",
        "mergeQueue",
        -1,
        { secret: "runtime-credential-value" },
      ],
      type: "runtime-credential-value",
    },
  ]);
  expect(diagnostics).toEqual([
    {
      code: "REDACTED",
      path: [
        "repository",
        "[redacted]",
        "mergeQueue",
        "[redacted]",
        "[redacted]",
      ],
      type: "REDACTED",
    },
  ]);
  expect(JSON.stringify(diagnostics)).not.toContain("runtime-credential-value");
});

test("diagnostic entry count, path depth and total output stay bounded", () => {
  const input = Array.from({ length: 1000 }, () => ({
    code: "x".repeat(10_000),
    path: Array.from({ length: 1000 }, () => "headRepository"),
    type: "x".repeat(10_000),
  }));
  const diagnostics = graphQLErrorDiagnostics(input);
  expect(diagnostics).toHaveLength(3);
  expect(diagnostics.every((error) => error.path?.length === 12)).toBe(true);
  expect(JSON.stringify(diagnostics).length).toBeLessThan(1200);
});

test.each([
  undefined,
  null,
  "runtime-credential-value",
  {},
  [null, "runtime-credential-value", { message: "runtime-credential-value" }],
])("malformed error metadata cannot expose arbitrary data", (input) => {
  expect(graphQLErrorDiagnostics(input)).toEqual([]);
});

test.each([
  { data: null },
  { data: { repository: null } },
  { data: { repository: {} } },
  {
    data: {
      repository: {
        mergeQueue: { entries: { nodes: [], pageInfo: { hasNextPage: true } } },
      },
    },
  },
])("missing or incomplete queue data still rejects", async (body) => {
  await expect(queueRead(body)).rejects.toBeInstanceOf(GitHubAppError);
});

test.each([
  { mergeQueue: null },
  { mergeQueue: { entries: { nodes: [], pageInfo: { hasNextPage: false } } } },
  {
    mergeQueue: {
      entries: {
        nodes: [{ headCommit: { oid: "a".repeat(40) } }],
        pageInfo: { hasNextPage: false },
      },
    },
  },
])("successful queue responses are unchanged", async (repository) => {
  const disabled = repository.mergeQueue === null;
  const snapshot = await queueRead(
    { data: { repository } },
    disabled ? [] : singletonRules
  );
  expect(snapshot.repository).toEqual(repository);
  expect(snapshot.policy).toEqual(
    disabled ? { kind: "disabled" } : { kind: "enabled", singleton: true }
  );
});
