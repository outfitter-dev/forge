import { expect, test } from "bun:test";

import { parseGateApp } from "../scripts/gate-app-response.ts";

const app = {
  client_id: "fixture",
  html_url: "https://example.org/apps/fixture",
  id: 123,
  pem: "fixture",
  slug: "fixture",
  webhook_secret: null,
};

test("conversion keeps only the fields used to configure the gate", () => {
  expect(parseGateApp({ ...app, extra: true })).toEqual(app);
  expect(
    parseGateApp({ ...app, webhook_secret: "fixture" })?.webhook_secret
  ).toBe("fixture");
});

test("malformed conversion fields are rejected before setup", () => {
  for (const invalid of [
    null,
    false,
    {},
    { ...app, client_id: undefined },
    { ...app, id: 0 },
    { ...app, id: 1.5 },
    { ...app, pem: [] },
    { ...app, webhook_secret: 42 },
  ]) {
    expect(parseGateApp(invalid)).toBeNull();
  }
});
