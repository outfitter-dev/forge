import type { CheckRoute } from "./check-types.ts";
import { isRecord } from "./github-response.ts";

/** Trusted issuance metadata. Matching syntax never authenticates its source. */
const isCheckRoute = (value: unknown): value is CheckRoute =>
  isRecord(value) &&
  Object.keys(value).length === 3 &&
  ["id", "jobId", "attemptId"].every(
    (key) =>
      Object.hasOwn(value, key) &&
      typeof value[key] === "string" &&
      /^[\w./:-]{1,200}$/u.test(value[key])
  );

export const issuedCheckRoute = (value: unknown): CheckRoute => {
  if (!isCheckRoute(value)) {
    throw new Error("Invalid trusted check route issuance");
  }
  return { attemptId: value.attemptId, id: value.id, jobId: value.jobId };
};

export const checkRouteReason = (
  value: unknown,
  expected: CheckRoute
): string | null => {
  if (value === undefined) {
    return "receipt-route-missing";
  }
  if (
    !isCheckRoute(value) ||
    value.id !== expected.id ||
    value.jobId !== expected.jobId ||
    value.attemptId !== expected.attemptId
  ) {
    return "receipt-route-mismatch";
  }
  return null;
};
