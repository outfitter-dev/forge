import { expect, test } from "bun:test";

import { publicAdmissionObservation } from "../src/public-admission-observation.ts";
import { BASE, HEAD, pullRequestResponse } from "./github-fixtures.ts";

const pull = () =>
  pullRequestResponse({
    base: {
      ref: "main",
      repo: { full_name: "outfitter-dev/forge", id: 100 },
      sha: BASE,
    },
    head: {
      ref: "feature",
      repo: { full_name: "outfitter-dev/forge", id: 100 },
      sha: HEAD,
    },
  });
const response = (body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, {
    headers: { date: "Wed, 09 Dec 2026 18:00:00 GMT", ...headers },
  });
const bodyFor = (url: string): unknown => {
  if (url.endsWith("/pulls/12")) {
    return pull();
  }
  if (url.endsWith("/branches/main")) {
    return { commit: { sha: BASE } };
  }
  if (url.includes("/compare/")) {
    return { merge_base_commit: { sha: BASE } };
  }
  if (url.includes("/check-runs?")) {
    return { check_runs: [], total_count: 0 };
  }
  if (url.includes("/statuses?")) {
    return [];
  }
  if (url.endsWith("/pulls?per_page=100")) {
    return [pull()];
  }
  throw new Error("Unexpected fixture URL");
};

test("public observation sends only bounded GETs and no ambient writer credential", async () => {
  const prior = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "fixture-writer-token-must-not-leave";
  const calls: string[] = [];
  try {
    const observation = await publicAdmissionObservation(12, (url, init) => {
      calls.push(url);
      expect(new URL(url).origin).toBe("https://api.github.com");
      expect(
        url.startsWith("https://api.github.com/repos/outfitter-dev/forge/")
      ).toBe(true);
      expect(init.method).toBe("GET");
      expect(init.body).toBeUndefined();
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBeNull();
      return Promise.resolve(response(bodyFor(url)));
    });
    expect(calls.length).toBe(6);
    expect(observation.source.access).toBe("public-unauthenticated-get");
    expect(observation.baseTip).toBe(BASE);
    expect(observation.mergeBase).toBe(BASE);
    expect(observation.review).toBeNull();
    expect(observation.threads).toBeNull();
  } finally {
    if (prior === undefined) {
      delete process.env.GH_TOKEN;
    } else {
      process.env.GH_TOKEN = prior;
    }
  }
});

test("incomplete public lists are refused rather than silently treated as complete", async () => {
  await expect(
    publicAdmissionObservation(12, (url) =>
      Promise.resolve(
        response(
          bodyFor(url),
          url.includes("/statuses?")
            ? { link: '<https://api.github.com/ignored>; rel="next"' }
            : {}
        )
      )
    )
  ).rejects.toThrow("public-read-incomplete");
  await expect(
    publicAdmissionObservation(12, (url) =>
      Promise.resolve(
        response(
          url.includes("/check-runs?")
            ? { check_runs: [], total_count: 1 }
            : bodyFor(url)
        )
      )
    )
  ).rejects.toThrow("public-observation-incomplete");
});

test("transport failures disclose fixed errors, and invalid subjects make no request", async () => {
  await expect(
    publicAdmissionObservation(12, () => {
      throw new Error("fixture-private-transport-detail");
    })
  ).rejects.toThrow(/^request-failed$/u);
  let calls = 0;
  await expect(
    publicAdmissionObservation(0, () => {
      calls += 1;
      return Promise.resolve(response({}));
    })
  ).rejects.toThrow("subject-invalid");
  expect(calls).toBe(0);
});
