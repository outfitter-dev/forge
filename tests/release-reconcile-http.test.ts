import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  createNpmRegistryReader,
  readGitHubActionsRun,
  reconcileRelease,
} from "../src/index.ts";
import type { ReleaseAuthorization } from "../src/index.ts";

const integrity = `sha512-${createHash("sha512").update("canary-0.0.2").digest("base64")}`;

const authorization: ReleaseAuthorization = {
  expiresAt: "2026-12-10T13:00:00Z",
  integrity,
  packageName: "@outfitter/forge-publish-canary",
  publisher: {
    dispatcher: "forge-release[bot]",
    environment: "npm-forge",
    repository: "outfitter-dev/forge",
    workflowPath: ".github/workflows/npm-publish.yml",
    workflowSha: "b".repeat(40),
  },
  releaseId: "canary-0.0.2",
  sourceRepository: "outfitter-dev/forge",
  sourceSha: "a".repeat(40),
  tag: "latest",
  version: "0.0.2",
};

const brokenStreamResponse = (chunk: string, status = 200): Response => {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new TextEncoder().encode(chunk));
        return;
      }
      controller.error(new Error("connection reset mid-stream"));
    },
  });
  return new Response(body, { status });
};

const trackedBodyResponse = (options: {
  headers?: Record<string, string>;
  onCancel: () => void;
  status: number;
}): Response => {
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      options.onCancel();
    },
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{}"));
    },
  });
  return new Response(body, {
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    status: options.status,
  });
};

const oversizedStream = (chunkSize: number, onCancel: () => void) => {
  const chunk = new Uint8Array(chunkSize);
  return new Response(
    new ReadableStream<Uint8Array>({
      cancel() {
        onCancel();
      },
      pull(controller) {
        controller.enqueue(chunk);
      },
    }),
    { status: 200 }
  );
};

describe("release-reconcile HTTP and clock hardening", () => {
  test("distinguishes mid-stream read errors (network) from JSON parse and byte-cap failures", async () => {
    const signal = AbortSignal.timeout(5000);
    const streamRun = await readGitHubActionsRun(
      "outfitter-dev/forge",
      42,
      "ghs_test",
      () => Promise.resolve(brokenStreamResponse('{"id":42')),
      signal
    );
    expect(streamRun).toMatchObject({
      error: "network",
      status: "unavailable",
    });

    const jsonRun = await readGitHubActionsRun(
      "outfitter-dev/forge",
      42,
      "ghs_test",
      () => Promise.resolve(new Response("{not-json", { status: 200 })),
      signal
    );
    expect(jsonRun).toMatchObject({
      error: "malformed-response",
      status: "unavailable",
    });

    const readerStreamFail = createNpmRegistryReader(
      "https://registry.npmjs.org",
      {
        fetch: () => Promise.resolve(brokenStreamResponse('{"name":"@o/p"')),
        now: () => 1_700_000_000_000,
      }
    );
    expect(await readerStreamFail("@outfitter/pkg", signal)).toEqual({
      reason: "network",
      status: "unavailable",
    });

    const readerJsonFail = createNpmRegistryReader(
      "https://registry.npmjs.org",
      {
        fetch: () => Promise.resolve(new Response("<html>bad</html>")),
        now: () => 1_700_000_000_000,
      }
    );
    expect(await readerJsonFail("@outfitter/pkg", signal)).toEqual({
      document: null,
      status: "found",
    });

    let runStreamCanceled = false;
    expect(
      await readGitHubActionsRun(
        "outfitter-dev/forge",
        42,
        "ghs_test",
        () =>
          Promise.resolve(
            oversizedStream(600_000, () => {
              runStreamCanceled = true;
            })
          ),
        signal
      )
    ).toMatchObject({ error: "malformed-response", status: "unavailable" });
    expect(runStreamCanceled).toBe(true);

    let pkgStreamCanceled = false;
    const readerOversizedStream = createNpmRegistryReader(
      "https://registry.npmjs.org",
      {
        fetch: () =>
          Promise.resolve(
            oversizedStream(4_000_000, () => {
              pkgStreamCanceled = true;
            })
          ),
        now: () => 1_700_000_000_000,
      }
    );
    expect(await readerOversizedStream("@outfitter/pkg", signal)).toEqual({
      document: null,
      status: "found",
    });
    expect(pkgStreamCanceled).toBe(true);
  });

  test("cancels response bodies on early non-200 and oversized content-length rejections", async () => {
    const signal = AbortSignal.timeout(5000);
    const canceledStatuses: number[] = [];

    for (const status of [401, 403, 404, 429, 500]) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential assertions per status code.
      await readGitHubActionsRun(
        "outfitter-dev/forge",
        42,
        "ghs_test",
        () =>
          Promise.resolve(
            trackedBodyResponse({
              onCancel: () => {
                canceledStatuses.push(status);
              },
              status,
            })
          ),
        signal
      );
    }
    expect(canceledStatuses).toEqual([401, 403, 404, 429, 500]);

    let oversizedRunCanceled = false;
    const oversizedRun = await readGitHubActionsRun(
      "outfitter-dev/forge",
      42,
      "ghs_test",
      () =>
        Promise.resolve(
          trackedBodyResponse({
            headers: { "content-length": String(2_000_000) },
            onCancel: () => {
              oversizedRunCanceled = true;
            },
            status: 200,
          })
        ),
      signal
    );
    expect(oversizedRunCanceled).toBe(true);
    expect(oversizedRun).toMatchObject({
      error: "malformed-response",
      status: "unavailable",
    });

    const registryCanceled: string[] = [];
    const reader404 = createNpmRegistryReader("https://registry.npmjs.org", {
      fetch: () =>
        Promise.resolve(
          trackedBodyResponse({
            onCancel: () => {
              registryCanceled.push("404");
            },
            status: 404,
          })
        ),
      now: () => 1_700_000_000_000,
    });
    expect(await reader404("@outfitter/pkg", signal)).toEqual({
      status: "not-found",
    });

    const readerOversized = createNpmRegistryReader(
      "https://registry.npmjs.org",
      {
        fetch: () =>
          Promise.resolve(
            trackedBodyResponse({
              headers: { "content-length": String(40_000_000) },
              onCancel: () => {
                registryCanceled.push("oversized");
              },
              status: 200,
            })
          ),
        now: () => 1_700_000_000_000,
      }
    );
    expect(await readerOversized("@outfitter/pkg", signal)).toEqual({
      document: null,
      status: "found",
    });
    expect(registryCanceled).toEqual(["404", "oversized"]);
  });

  test("skips idle final backoff sleep when delay >= afterRead and preserves budget for npm", async () => {
    let current = 1_700_000_000_000;
    const slept: number[] = [];
    let registryCalls = 0;

    const result = await reconcileRelease(
      {
        authorization,
        initialDelayMs: 5000,
        maxAttempts: 5,
        maxDelayMs: 5000,
        runId: 77,
        timeoutMs: 10_000,
        token: "ghs_test",
      },
      {
        fetch: (input) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.startsWith("https://api.github.com/")) {
            return Promise.resolve(
              Response.json({
                conclusion: null,
                html_url:
                  "https://github.com/outfitter-dev/forge/actions/runs/77",
                id: 77,
                status: "in_progress",
              })
            );
          }
          registryCalls += 1;
          return Promise.resolve(new Response("{not-json", { status: 200 }));
        },
        now: () => current,
        sleep: (ms) => {
          slept.push(ms);
          current += ms;
          return Promise.resolve();
        },
      }
    );

    // Slept once (5000ms) for Actions polling; skipped the idle second 5000ms sleep
    // because delay (5000) >= afterRead (5000), leaving 5000ms for npm observation.
    expect(slept).toEqual([5000]);
    expect(registryCalls).toBe(1);
    expect(result).toMatchObject({
      kind: "forge-release-reconcile",
      observation: {
        attempts: 1,
        policy: { timeoutMs: 5000 },
      },
      status: "blocked",
    });
  });

  test.each([
    ["clock regression", [1_700_000_005_000, 1_700_000_004_000]],
    ["NaN clock", [1_700_000_005_000, Number.NaN]],
  ])(
    "classifies %s after pollGitHubActionsRun as invalid-input / blocked",
    async (_label, postPollTimes) => {
      const sequence = [1_700_000_000_000, 1_700_000_000_000, ...postPollTimes];
      let index = 0;
      const result = await reconcileRelease(
        {
          authorization,
          noWait: true,
          runId: 88,
          timeoutMs: 10_000,
          token: "ghs_test",
        },
        {
          fetch: () =>
            Promise.resolve(
              Response.json({
                conclusion: null,
                html_url:
                  "https://github.com/outfitter-dev/forge/actions/runs/88",
                id: 88,
                status: "in_progress",
              })
            ),
          now: () => {
            const value = sequence[index] ?? sequence.at(-1) ?? 0;
            index += 1;
            return value;
          },
          sleep: () => Promise.resolve(),
        }
      );

      expect(result).toMatchObject({
        kind: "forge-release-reconcile",
        observation: {
          attempts: 0,
          complete: false,
          stopped: "invalid-input",
        },
        status: "blocked",
      });
    }
  );

  test("latches clock regression inside createNpmRegistryReader even if later now() calls recover", async () => {
    // Sequence: started (1000), poll started/budget/afterRead (1000,1000,1000), afterRunNow (1000),
    // observe started/budget (1000,1000), npmPackumentUrl cache-buster regresses to 500 -> latches invalid,
    // even though observe remaining() sees recovered 1100.
    const sequence = [
      1_700_000_001_000, 1_700_000_001_000, 1_700_000_001_000,
      1_700_000_001_000, 1_700_000_001_000, 1_700_000_001_000,
      1_700_000_000_500, 1_700_000_001_100,
    ];
    let index = 0;
    const result = await reconcileRelease(
      {
        authorization,
        noWait: true,
        runId: 89,
        timeoutMs: 10_000,
        token: "ghs_test",
      },
      {
        fetch: (input) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.startsWith("https://api.github.com/")) {
            return Promise.resolve(
              Response.json({
                conclusion: "success",
                html_url:
                  "https://github.com/outfitter-dev/forge/actions/runs/89",
                id: 89,
                status: "completed",
              })
            );
          }
          return Promise.resolve(new Response("Not Found", { status: 404 }));
        },
        now: () => {
          const value = sequence[index] ?? 1_700_000_001_100;
          index += 1;
          return value;
        },
        sleep: () => Promise.resolve(),
      }
    );

    expect(result).toMatchObject({
      kind: "forge-release-reconcile",
      observation: {
        attempts: 0,
        complete: false,
        stopped: "invalid-input",
      },
      status: "blocked",
    });
  });
});
