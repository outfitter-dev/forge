import { isRecord } from "../src/github-response.ts";

export const jsonValue = (text: string): unknown => {
  const value: unknown = JSON.parse(text);
  return value;
};

export const fixtureRecord = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new TypeError("Expected a JSON object");
  }
  return value;
};

export const jsonRecord = (text: string) => fixtureRecord(jsonValue(text));

export const optionalRecord = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : {};

export const reviewQuery = (text: string) => {
  const { query, variables } = jsonRecord(text);
  if (typeof query !== "string" || !query.includes("ForgePullRequestReviews")) {
    return null;
  }
  const { number = 12, after = null } = optionalRecord(variables);
  if (
    typeof number !== "number" ||
    (after !== null && typeof after !== "string")
  ) {
    throw new TypeError("Invalid review query variables");
  }
  return { after, number };
};
