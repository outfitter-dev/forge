import { isRecord } from "../github-response.ts";

const ERROR_CODES = new Set([
  "FORBIDDEN",
  "GRAPHQL_VALIDATION_FAILED",
  "INSUFFICIENT_SCOPES",
  "INTERNAL",
  "NOT_FOUND",
  "RATE_LIMITED",
  "UNAUTHORIZED",
  "UNPROCESSABLE",
]);

// Only fields in ForgeMergeQueue can appear in diagnostics. Array positions
// and unknown components become static markers instead of runtime values.
const QUERY_FIELDS = new Set([
  "baseCommit",
  "baseRefName",
  "baseRefOid",
  "configuration",
  "entries",
  "hasNextPage",
  "headCommit",
  "headRefOid",
  "headRepository",
  "id",
  "isDraft",
  "isResolved",
  "labels",
  "maximumEntriesToBuild",
  "maximumEntriesToMerge",
  "mergeQueue",
  "name",
  "nameWithOwner",
  "nodes",
  "number",
  "oid",
  "pageInfo",
  "position",
  "pullRequest",
  "ref",
  "repository",
  "reviewDecision",
  "reviewThreads",
  "state",
  "target",
]);

interface ErrorDiagnostic {
  code?: string;
  path?: string[];
  type?: string;
}

const safeCode = (value: unknown): string | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }
  return value.length <= 32 && ERROR_CODES.has(value) ? value : "REDACTED";
};

const safePath = (value: unknown): string[] | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return ["[redacted]"];
  }
  return value.slice(0, 12).map((component: unknown) => {
    if (
      typeof component === "number" &&
      Number.isSafeInteger(component) &&
      component >= 0
    ) {
      return "[]";
    }
    return typeof component === "string" &&
      component.length <= 32 &&
      QUERY_FIELDS.has(component)
      ? component
      : "[redacted]";
  });
};

/** Bounded allowlisted metadata only. Upstream messages are never retained. */
export const graphQLErrorDiagnostics = (errors: unknown): ErrorDiagnostic[] => {
  if (!Array.isArray(errors)) {
    return [];
  }
  return errors
    .slice(0, 3)
    .filter(isRecord)
    .map((error) => {
      const extensions = isRecord(error.extensions) ? error.extensions : {};
      const code = safeCode(extensions.code ?? error.code);
      const path = safePath(error.path);
      const type = safeCode(error.type);
      return {
        ...(code === undefined ? {} : { code }),
        ...(path === undefined ? {} : { path }),
        ...(type === undefined ? {} : { type }),
      };
    })
    .filter((diagnostic) => Object.keys(diagnostic).length > 0);
};
