import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";

import { claimReleaseAuthorization } from "../src/index.ts";
import type { ReleaseAuthorization } from "../src/index.ts";
import {
  dispatchRelease,
  releaseDispatchRequest,
  ReleaseDispatchError,
} from "../src/release-dispatch.ts";
import { signReleaseDigest } from "../src/release-signature.ts";
import { fetchUrl } from "./fetch-fixtures.ts";

const authorization: ReleaseAuthorization = {
  expiresAt: "2026-12-04T13:00:00Z",
  integrity: `sha512-${createHash("sha512").update("canary").digest("base64")}`,
  packageName: "@example/canary",
  publisher: {
    dispatcher: "example-forge[bot]",
    environment: "npm-forge",
    repository: "example/forge",
    workflowPath: ".github/workflows/npm-publish.yml",
    workflowSha: "b".repeat(40),
  },
  releaseId: "canary-0.0.1",
  sourceRepository: "example/forge",
  sourceSha: "a".repeat(40),
  tag: "latest",
  version: "0.0.1",
};
const decided = claimReleaseAuthorization(
  authorization,
  [],
  "2026-12-04T12:00:00Z"
);
if (decided.decision !== "claim") {
  throw new Error("fixture must claim");
}
const claim = decided;
const signature = signReleaseDigest(
  claim.digest,
  generateKeyPairSync("ml-dsa-65").privateKey
);

const respond = (status: number, body?: unknown) => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetch = Object.assign(
    (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ init, url: fetchUrl(url) });
      return Promise.resolve(
        body === undefined
          ? new Response(null, { status })
          : Response.json(body, { status })
      );
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  return { calls, fetch };
};

const options = (fetch: typeof globalThis.fetch) => ({
  claim,
  fetch,
  packageDirectory: "canary",
  ref: "main",
  signature,
  timeoutMs: 5000,
  token: "ghs_test",
});

describe("release dispatch", () => {
  test("sends the claimed snapshot and its digest as separate inputs", () => {
    const request = releaseDispatchRequest(claim, signature, "canary", "main");
    expect(request.url).toBe(
      "https://api.github.com/repos/example/forge/actions/workflows/npm-publish.yml/dispatches"
    );
    expect(JSON.parse(request.body)).toEqual({
      inputs: {
        authorization: JSON.stringify(claim.authorization),
        digest: claim.digest,
        package_dir: "canary",
        signature,
      },
      ref: "main",
      return_run_details: true,
    });
  });

  test.each(["main", "release/stable", "v1.2.3", "feat/x-1_2"])(
    "accepts branch %s",
    (ref) => {
      expect(() =>
        releaseDispatchRequest(claim, signature, "canary", ref)
      ).not.toThrow();
    }
  );

  test.each([
    ["../other", "main"],
    ["canary/../..", "main"],
    ["/abs", "main"],
    ["canary..v2", "main"],
    ["...", "main"],
    ["canary", "main..x"],
    ["canary", "release/"],
    ["canary", "/main"],
    ["canary", "a//b"],
    ["canary", "main.lock"],
    ["canary", ".hidden"],
    ["canary", "main."],
    ["canary", "-main"],
    ["canary", "main branch"],
    ["canary", "HEAD"],
  ])("refuses package directory %s with ref %s", (directory, ref) => {
    expect(() =>
      releaseDispatchRequest(claim, signature, directory, ref)
    ).toThrow(ReleaseDispatchError);
  });

  test("reports a request it could not build as not sent, without fetching", async () => {
    const { calls, fetch } = respond(200, {});
    expect(
      await dispatchRelease({
        claim,
        fetch,
        packageDirectory: "../other",
        ref: "main",
        signature,
        timeoutMs: 1000,
        token: "t",
      })
    ).toMatchObject({ status: "not-sent" });
    expect(calls).toHaveLength(0);
  });

  test("reports the run GitHub started, with one request", async () => {
    const { calls, fetch } = respond(200, {
      html_url: "https://github.com/example/forge/actions/runs/7",
      run_url: "https://api.github.com/repos/example/forge/actions/runs/7",
      workflow_run_id: 7,
    });
    expect(await dispatchRelease(options(fetch))).toEqual({
      htmlUrl: "https://github.com/example/forge/actions/runs/7",
      runId: 7,
      status: "dispatched",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe(
      "Bearer ghs_test"
    );
  });

  test("a dispatch without run details is still dispatched", async () => {
    expect(await dispatchRelease(options(respond(204).fetch))).toEqual({
      htmlUrl: null,
      runId: null,
      status: "dispatched",
    });
  });

  test("a client error is refused, a server error or no answer is unknown", async () => {
    expect(await dispatchRelease(options(respond(422, {}).fetch))).toEqual({
      httpStatus: 422,
      status: "refused",
    });
    expect(await dispatchRelease(options(respond(502).fetch))).toEqual({
      status: "unknown",
    });
    const offline = Object.assign(
      () => Promise.reject(new TypeError("network")),
      { preconnect: globalThis.fetch.preconnect }
    );
    expect(await dispatchRelease(options(offline))).toEqual({
      status: "unknown",
    });
  });
});
