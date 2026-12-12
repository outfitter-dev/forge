import { isRecord } from "../src/github-response.ts";

export const jsonValue = (text: string): unknown => {
  const value: unknown = JSON.parse(text);
  return value;
};

export const jsonRecord = (text: string): Record<string, unknown> => {
  const value = jsonValue(text);
  if (!isRecord(value)) {
    throw new TypeError("Expected a JSON object");
  }
  return value;
};
