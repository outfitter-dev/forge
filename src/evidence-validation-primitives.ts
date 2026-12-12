import type { Provenance, ValidationIssue } from "./evidence-types.ts";

export class InvalidEvidenceError extends Error {
  readonly issue: ValidationIssue;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "InvalidEvidenceError";
    this.issue = { message, path };
  }
}

export const invalid = (path: string, message: string): never => {
  throw new InvalidEvidenceError(path, message);
};

const jsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);

export const object = (value: unknown, path: string, keys: string[]) => {
  if (!jsonObject(value)) {
    return invalid(path, "expected a JSON object");
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      invalid(`${path}.${key}`, "unsupported field");
    }
  }
  return value;
};

export const array = (value: unknown, path: string): unknown[] => {
  if (!Array.isArray(value)) {
    return invalid(path, "expected an array");
  }
  return value;
};

export const text = (value: unknown, path: string): string => {
  if (typeof value !== "string" || !value || value.trim() !== value) {
    return invalid(path, "expected a nonempty trimmed string");
  }
  return value;
};

export const choice: <T>(
  value: unknown,
  path: string,
  choices: readonly T[]
) => asserts value is T = (value, path, choices) => {
  if (!choices.some((allowed) => allowed === value)) {
    invalid(path, `expected one of ${choices.join(", ")}`);
  }
};

export const count: (
  value: unknown,
  path: string
) => asserts value is number = (value, path) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    invalid(path, "expected a nonnegative safe integer");
  }
};

export const isLowerHexDigest = (
  value: unknown,
  length: number
): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length === length &&
  !/[^\da-f]/u.test(value);

export const isLiteralTrue = (value: unknown): value is true =>
  typeof value === "boolean" && value;

export const isLiteralFalse = (value: unknown): value is false =>
  typeof value === "boolean" && !value;

export const digest = (value: unknown, path: string, length: number) => {
  const result = text(value, path);
  if (!isLowerHexDigest(result, length)) {
    invalid(path, `expected ${length} lowercase hexadecimal characters`);
  }
};

export const repository = (value: unknown, path: string) => {
  if (!/^[\w.-]+\/[\w.-]+$/u.test(text(value, path))) {
    invalid(path, "expected an explicit owner/repository identity");
  }
};

export const subject = (value: unknown, path: string, kind?: string) => {
  const result = object(value, path, [
    "kind",
    "repository",
    "headSha",
    "baseSha",
    "id",
  ]);
  choice(
    result.kind,
    `${path}.kind`,
    kind !== undefined && kind !== "" ? [kind] : ["pull_request", "merge_group"]
  );
  repository(result.repository, `${path}.repository`);
  digest(result.headSha, `${path}.headSha`, 40);
  digest(result.baseSha, `${path}.baseSha`, 40);
  if (result.kind === "pull_request") {
    count(result.id, `${path}.id`);
    if (result.id === 0) {
      invalid(`${path}.id`, "expected a positive PR number");
    }
  } else if ("id" in result) {
    invalid(`${path}.id`, "a candidate is not a PR");
  }
};

export const producer = (
  value: unknown,
  path: string,
  extra: string[] = []
) => {
  const result = object(value, path, [
    "producer",
    "runtimeFingerprint",
    ...extra,
  ]);
  text(result.producer, `${path}.producer`);
  digest(result.runtimeFingerprint, `${path}.runtimeFingerprint`, 64);
  return result;
};

export const provenance: (
  value: unknown,
  path: string
) => asserts value is Provenance = (value, path) => {
  const result = producer(value, path, ["runId"]);
  text(result.runId, `${path}.runId`);
};
