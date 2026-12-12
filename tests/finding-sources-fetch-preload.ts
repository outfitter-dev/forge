/** Adds the scoped review-body GraphQL read to the existing credential-free gate fixture. */
import { appendFileSync, readFileSync } from "node:fs";

import { fetchUrl } from "./fetch-fixtures.ts";
import { jsonRecord, optionalRecord } from "./json-fixtures.ts";

const previous = globalThis.fetch;
const count = { findingReviews: 0, findingThreads: 0 };
const record = (input: Parameters<typeof fetch>[0], init: RequestInit) => {
  appendFileSync(
    process.env.FORGE_GATE_TEST_REQUESTS ?? "",
    `${JSON.stringify({
      body: init.body ?? null,
      cache: init.cache ?? null,
      headers: Object.fromEntries(new Headers(init.headers)),
      method: init.method ?? "GET",
      redirect: init.redirect ?? null,
      url: fetchUrl(input),
    })}\n`
  );
};
const scopedFetch = (
  input: Parameters<typeof fetch>[0],
  init: RequestInit = {}
): Promise<Response> => {
  const url = new URL(fetchUrl(input));
  const parsedQuery =
    typeof init.body === "string" ? jsonRecord(init.body).query : undefined;
  const query = typeof parsedQuery === "string" ? parsedQuery : undefined;
  const field =
    query?.includes("ForgeFindingThreads") === true
      ? "findingThreads"
      : "findingReviews";
  if (
    url.origin !== "https://api.github.com" ||
    url.pathname !== "/graphql" ||
    query?.includes("ForgeFinding") !== true
  ) {
    return previous(input, init);
  }
  const script = jsonRecord(
    readFileSync(process.env.FORGE_GATE_TEST_SCRIPT ?? "", "utf-8")
  );
  const passes = Array.isArray(script.passes) ? script.passes : [];
  const selected = optionalRecord(
    passes[Math.min(count[field], passes.length - 1)]
  );
  const answer = optionalRecord(selected[field]);
  count[field] += 1;
  record(input, init);
  if (!("body" in answer)) {
    throw new TypeError("unscripted scoped review read");
  }
  return Promise.resolve(
    Response.json(answer.body, {
      status: typeof answer.status === "number" ? answer.status : 200,
    })
  );
};
Reflect.set(globalThis, "fetch", scopedFetch);
