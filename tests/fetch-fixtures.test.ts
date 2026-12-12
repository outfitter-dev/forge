import { expect, test } from "bun:test";

import { fetchUrl, textBody } from "./fetch-fixtures.ts";

test("fetch fixtures preserve request URLs and the exact query string", () => {
  const url = "https://example.test/p?q=a%20b&q=c+d";
  expect(fetchUrl(url)).toBe(url);
  expect(fetchUrl(new URL(url))).toBe(url);
  expect(fetchUrl(new Request(url))).toBe(url);
});

test("text fixtures reject missing and non-text bodies before parsing", () => {
  const query = '{"query":"query Q { viewer { login } }"}';
  expect(textBody(query)).toBe(query);
  expect(textBody("")).toBe("");
  for (const body of [
    null,
    undefined,
    new URLSearchParams("a=b"),
    new Blob([query]),
  ]) {
    expect(() => textBody(body)).toThrow(TypeError);
  }
});
