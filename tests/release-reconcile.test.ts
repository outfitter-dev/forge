import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  createNpmRegistryReader,
  decideReleaseReconciliation,
  npmPackumentUrl,
  parseGitHubActionsRun,
  readGitHubActionsRun,
  reconcileRelease,
  releaseAuthorizationDigest,
  SLSA_PROVENANCE_PREDICATE_V1,
  validateRegistryUrl,
} from "../src/index.ts";
import type {
  NpmObservationResult,
  ReleaseAuthorization,
  ReleaseRunObservation,
} from "../src/index.ts";
import { runReleaseReconcile } from "../src/run-release-reconcile.ts";

const integrity = `sha512-${createHash("sha512").update("canary-0.0.2").digest("base64")}`;
const otherIntegrity = `sha512-${createHash("sha512").update("other-tarball").digest("base64")}`;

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
const digest = releaseAuthorizationDigest(authorization) ?? "";

const matchingPackument = (overrides?: {
  integrity?: string;
  predicateType?: string;
  tagVersion?: string;
}) => {
  const predicate = overrides?.predicateType;
  let attestationsField: Record<string, unknown> = {
    attestations: {
      provenance: {
        predicateType: SLSA_PROVENANCE_PREDICATE_V1,
      },
    },
  };
  if (predicate === "") {
    attestationsField = {};
  } else if (predicate !== undefined) {
    attestationsField = {
      attestations: {
        provenance: {
          predicateType: predicate,
        },
      },
    };
  }
  return {
    "dist-tags": {
      latest: overrides?.tagVersion ?? authorization.version,
    },
    name: authorization.packageName,
    versions: {
      [authorization.version]: {
        dist: {
          ...attestationsField,
          integrity: overrides?.integrity ?? authorization.integrity,
        },
        name: authorization.packageName,
        version: authorization.version,
      },
    },
  };
};

const fakeClock = (start = 1_700_000_000_000) => {
  let current = start;
  const slept: number[] = [];
  return {
    now: () => current,
    sleep: (ms: number) => {
      slept.push(ms);
      current += ms;
      return Promise.resolve();
    },
    slept,
  };
};

describe("release-reconcile pure helpers", () => {
  test("validateRegistryUrl enforces HTTPS except explicit localhost/loopback", () => {
    expect(validateRegistryUrl("https://registry.npmjs.org")).toBe(
      "https://registry.npmjs.org"
    );
    expect(validateRegistryUrl("https://registry.npmjs.org/")).toBe(
      "https://registry.npmjs.org"
    );
    expect(validateRegistryUrl("http://localhost:4873/")).toBe(
      "http://localhost:4873"
    );
    expect(validateRegistryUrl("http://127.0.0.1:8080/npm/")).toBe(
      "http://127.0.0.1:8080/npm"
    );
    expect(validateRegistryUrl("http://[::1]:8080")).toBe("http://[::1]:8080");

    for (const bad of [
      "http://registry.npmjs.org",
      "ftp://registry.npmjs.org",
      "https://user:pass@registry.npmjs.org",
      "https://registry.npmjs.org?foo=bar",
      "https://registry.npmjs.org#frag",
      "not-a-url",
    ]) {
      expect(validateRegistryUrl(bad)).toBeNull();
    }
  });

  test("npmPackumentUrl encodes scoped and unscoped package names with cache-busting query", () => {
    expect(
      npmPackumentUrl(
        "https://registry.npmjs.org",
        "@outfitter/forge-publish-canary",
        "123-1"
      )
    ).toBe(
      "https://registry.npmjs.org/@outfitter%2Fforge-publish-canary?forge_check=123-1"
    );
    expect(
      npmPackumentUrl("https://registry.npmjs.org", "forge-canary", "123-2")
    ).toBe("https://registry.npmjs.org/forge-canary?forge_check=123-2");
  });

  test("parseGitHubActionsRun sanitizes run fields and rejects malformed payloads", () => {
    expect(
      parseGitHubActionsRun(42, {
        conclusion: "failure",
        extra_secret: "should-not-appear",
        html_url: "https://github.com/outfitter-dev/forge/actions/runs/42",
        id: 42,
        status: "completed",
      })
    ).toEqual({
      conclusion: "failure",
      htmlUrl: "https://github.com/outfitter-dev/forge/actions/runs/42",
      runId: 42,
      status: "completed",
    });

    expect(
      parseGitHubActionsRun(42, {
        conclusion: null,
        html_url: "https://evil.example/runs/42",
        id: 42,
        status: "in_progress",
      })
    ).toEqual({
      conclusion: null,
      htmlUrl: null,
      runId: 42,
      status: "in_progress",
    });

    expect(
      parseGitHubActionsRun(42, { id: 99, status: "completed" })
    ).toMatchObject({ error: "malformed-response", status: "unavailable" });
    expect(parseGitHubActionsRun(42, { status: "completed" })).toMatchObject({
      error: "malformed-response",
      status: "unavailable",
    });
    expect(
      parseGitHubActionsRun(42, { id: 42, status: "unavailable" })
    ).toMatchObject({ error: "malformed-response", status: "unavailable" });
    expect(parseGitHubActionsRun(42, "raw error string")).toMatchObject({
      error: "malformed-response",
      status: "unavailable",
    });
  });

  test("exported transport helpers validate repository, runId, and registryBase at the boundary", async () => {
    let called = false;
    const trackingFetch = () => {
      called = true;
      return Promise.resolve(new Response("unexpected", { status: 500 }));
    };
    const signal = AbortSignal.timeout(5000);
    expect(
      await readGitHubActionsRun(
        "../bad/repo",
        42,
        "ghs_test",
        trackingFetch,
        signal
      )
    ).toMatchObject({ error: "invalid-input", status: "unavailable" });
    expect(
      await readGitHubActionsRun(
        "outfitter-dev/forge",
        0,
        "ghs_test",
        trackingFetch,
        signal
      )
    ).toMatchObject({ error: "invalid-input", status: "unavailable" });
    expect(called).toBe(false);

    expect(() =>
      createNpmRegistryReader("http://registry.npmjs.org", {
        fetch: trackingFetch,
        now: () => 1_700_000_000_000,
      })
    ).toThrow(RangeError);
  });

  test("decideReleaseReconciliation covers every deterministic outcome", () => {
    const baseObs: Omit<
      NpmObservationResult,
      "complete" | "packages" | "stopped"
    > = {
      attempts: 1,
      policy: null,
      provenanceVerification: "reference-only",
      publications: [],
      schemaVersion: 1,
    };
    const complete: NpmObservationResult = {
      ...baseObs,
      complete: true,
      packages: [{ reasons: [], state: "complete" }],
      stopped: "complete",
    };
    const incomplete: NpmObservationResult = {
      ...baseObs,
      complete: false,
      packages: [{ reasons: ["missing-version"], state: "incomplete" }],
      stopped: "attempt-limit",
    };
    const conflict: NpmObservationResult = {
      ...baseObs,
      complete: false,
      packages: [{ reasons: ["integrity-conflict"], state: "conflict" }],
      stopped: "blocked",
    };
    const failedRun: ReleaseRunObservation = {
      conclusion: "failure",
      htmlUrl: "https://github.com/outfitter-dev/forge/actions/runs/7",
      runId: 7,
      status: "completed",
    };
    const runningRun: ReleaseRunObservation = {
      conclusion: null,
      htmlUrl: "https://github.com/outfitter-dev/forge/actions/runs/7",
      runId: 7,
      status: "in_progress",
    };
    const succeededRun: ReleaseRunObservation = {
      conclusion: "success",
      htmlUrl: "https://github.com/outfitter-dev/forge/actions/runs/7",
      runId: 7,
      status: "completed",
    };
    const unavailableRun: ReleaseRunObservation = {
      conclusion: null,
      error: "github-error",
      htmlUrl: null,
      runId: 7,
      status: "unavailable",
    };

    expect(decideReleaseReconciliation(complete, failedRun)).toBe("published");
    expect(decideReleaseReconciliation(complete, unavailableRun)).toBe(
      "published"
    );
    expect(decideReleaseReconciliation(complete, null)).toBe("published");
    expect(decideReleaseReconciliation(conflict, runningRun)).toBe("blocked");
    expect(decideReleaseReconciliation(conflict, failedRun)).toBe("blocked");
    expect(decideReleaseReconciliation(incomplete, null)).toBe("pending");
    expect(decideReleaseReconciliation(incomplete, runningRun)).toBe("pending");
    expect(decideReleaseReconciliation(incomplete, succeededRun)).toBe(
      "pending"
    );
    expect(decideReleaseReconciliation(incomplete, unavailableRun)).toBe(
      "blocked"
    );
    expect(decideReleaseReconciliation(incomplete, failedRun)).toBe("failed");
  });
});

const makeRunAndMissingRegistryFetch =
  (runResponse: () => Response) => (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith("https://api.github.com/")) {
      return Promise.resolve(runResponse());
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };

const noopFetch = () => Promise.reject(new Error("should not fetch"));

const noopRuntime = (env: Record<string, string | undefined> = {}) => ({
  env,
  fetch: noopFetch,
  now: () => 1_700_000_000_000,
});

describe("reconcileRelease orchestration", () => {
  test("returns published even when Actions run failed (E403 duplicate callback / lost response)", async () => {
    const requests: { headers: Record<string, string>; url: string }[] = [];
    const fetchMock = (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      requests.push({
        headers: Object.fromEntries(headers.entries()),
        url,
      });
      if (url.startsWith("https://api.github.com/")) {
        return Promise.resolve(
          Response.json({
            conclusion: "failure",
            html_url: "https://github.com/outfitter-dev/forge/actions/runs/55",
            id: 55,
            status: "completed",
          })
        );
      }
      return Promise.resolve(Response.json(matchingPackument()));
    };

    const clock = fakeClock();
    const result = await reconcileRelease(
      {
        authorization,
        maxAttempts: 3,
        runId: 55,
        timeoutMs: 30_000,
        token: "ghs_secret_token_should_not_leak",
      },
      { fetch: fetchMock, now: clock.now, sleep: clock.sleep }
    );

    expect(result.kind).toBe("forge-release-reconcile");
    if (result.kind !== "forge-release-reconcile") {
      return;
    }
    expect(result.status).toBe("published");
    expect(result.digest).toBe(digest);
    expect(result.run).toEqual({
      conclusion: "failure",
      htmlUrl: "https://github.com/outfitter-dev/forge/actions/runs/55",
      runId: 55,
      status: "completed",
    });
    expect(result.observation.complete).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toBe(
      "https://api.github.com/repos/outfitter-dev/forge/actions/runs/55"
    );
    expect(requests[0]?.headers.authorization).toBe(
      "Bearer ghs_secret_token_should_not_leak"
    );
    expect(requests[1]?.url).toContain(
      "https://registry.npmjs.org/@outfitter%2Fforge-publish-canary?forge_check="
    );
    expect(requests[1]?.headers["cache-control"]).toBe("no-cache");
    expect(requests[1]?.headers.authorization).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(
      "ghs_secret_token_should_not_leak"
    );
  });

  test("polls run until completed and polls cache-busted registry until propagated", async () => {
    let runChecks = 0;
    let registryChecks = 0;
    const registryUrls: string[] = [];
    const fetchMock = (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("https://api.github.com/")) {
        runChecks += 1;
        return Promise.resolve(
          Response.json(
            runChecks === 1
              ? {
                  conclusion: null,
                  html_url:
                    "https://github.com/outfitter-dev/forge/actions/runs/88",
                  id: 88,
                  status: "in_progress",
                }
              : {
                  conclusion: "success",
                  html_url:
                    "https://github.com/outfitter-dev/forge/actions/runs/88",
                  id: 88,
                  status: "completed",
                }
          )
        );
      }
      registryChecks += 1;
      registryUrls.push(url);
      if (registryChecks === 1) {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      if (registryChecks === 2) {
        return Promise.resolve(
          Response.json(matchingPackument({ predicateType: "" }))
        );
      }
      return Promise.resolve(Response.json(matchingPackument()));
    };

    const clock = fakeClock();
    const result = await reconcileRelease(
      {
        authorization,
        initialDelayMs: 500,
        maxAttempts: 5,
        maxDelayMs: 2000,
        runId: 88,
        timeoutMs: 30_000,
        token: "ghs_test",
      },
      { fetch: fetchMock, now: clock.now, sleep: clock.sleep }
    );

    expect(result).toMatchObject({
      kind: "forge-release-reconcile",
      observation: { attempts: 3, complete: true },
      run: { conclusion: "success", runId: 88, status: "completed" },
      status: "published",
    });
    expect(runChecks).toBe(2);
    expect(registryUrls).toHaveLength(3);
    expect(new Set(registryUrls).size).toBe(3);
  });

  test("returns pending when run is still in progress and registry is incomplete", async () => {
    const fetchMock = makeRunAndMissingRegistryFetch(() =>
      Response.json({
        conclusion: null,
        html_url: "https://github.com/outfitter-dev/forge/actions/runs/91",
        id: 91,
        status: "in_progress",
      })
    );

    const clock = fakeClock();
    const result = await reconcileRelease(
      {
        authorization,
        noWait: true,
        runId: 91,
        timeoutMs: 10_000,
        token: "ghs_test",
      },
      { fetch: fetchMock, now: clock.now, sleep: clock.sleep }
    );

    expect(result).toMatchObject({
      kind: "forge-release-reconcile",
      observation: { attempts: 1, complete: false },
      run: { conclusion: null, runId: 91, status: "in_progress" },
      status: "pending",
    });
    expect(clock.slept).toEqual([]);
  });

  test("returns failed when run failed and registry remains absent", async () => {
    const fetchMock = makeRunAndMissingRegistryFetch(() =>
      Response.json({
        conclusion: "failure",
        html_url: "https://github.com/outfitter-dev/forge/actions/runs/92",
        id: 92,
        status: "completed",
      })
    );

    const clock = fakeClock();
    const result = await reconcileRelease(
      {
        authorization,
        noWait: true,
        runId: 92,
        timeoutMs: 10_000,
        token: "ghs_test",
      },
      { fetch: fetchMock, now: clock.now, sleep: clock.sleep }
    );

    expect(result).toMatchObject({
      kind: "forge-release-reconcile",
      run: { conclusion: "failure", runId: 92, status: "completed" },
      status: "failed",
    });
  });

  test.each([
    [
      "integrity conflict",
      () =>
        Response.json(matchingPackument({ integrity: otherIntegrity }), {
          status: 200,
        }),
      "conflict",
    ],
    [
      "invalid registry JSON",
      () => new Response("<html>502</html>", { status: 200 }),
      "invalid",
    ],
    [
      "registry unavailable",
      () => new Response("upstream internal trace xyz", { status: 503 }),
      "unavailable",
    ],
  ])(
    "returns blocked on %s without leaking upstream body",
    async (_label, makeResponse, expectedState) => {
      const fetchMock = () => Promise.resolve(makeResponse());
      const clock = fakeClock();
      const result = await reconcileRelease(
        {
          authorization,
          maxAttempts: 3,
          timeoutMs: 10_000,
        },
        { fetch: fetchMock, now: clock.now, sleep: clock.sleep }
      );
      expect(result).toMatchObject({
        kind: "forge-release-reconcile",
        observation: {
          attempts: 1,
          packages: [{ state: expectedState }],
          stopped: "blocked",
        },
        run: null,
        status: "blocked",
      });
      expect(JSON.stringify(result)).not.toContain("upstream internal trace");
    }
  );

  test("sanitizes GitHub API errors and never leaks token or upstream text", async () => {
    const fetchMock = makeRunAndMissingRegistryFetch(
      () =>
        new Response("raw upstream github error secret-detail", {
          status: 500,
        })
    );

    const clock = fakeClock();
    const result = await reconcileRelease(
      {
        authorization,
        noWait: true,
        runId: 99,
        timeoutMs: 10_000,
        token: "ghs_top_secret",
      },
      { fetch: fetchMock, now: clock.now, sleep: clock.sleep }
    );

    expect(result).toMatchObject({
      kind: "forge-release-reconcile",
      run: {
        conclusion: null,
        error: "github-error",
        htmlUrl: null,
        runId: 99,
        status: "unavailable",
      },
      status: "blocked",
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("ghs_top_secret");
    expect(serialized).not.toContain("secret-detail");
  });

  test("enforces one shared deadline across Actions polling and npm observation without granting extra time", async () => {
    let registryCalled = false;
    const clock = fakeClock(1_700_000_000_000);
    const fetchMock = (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("https://api.github.com/")) {
        return Promise.resolve(
          Response.json({
            conclusion: null,
            html_url: "https://github.com/outfitter-dev/forge/actions/runs/77",
            id: 77,
            status: "in_progress",
          })
        );
      }
      registryCalled = true;
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    };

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
      { fetch: fetchMock, now: clock.now, sleep: clock.sleep }
    );

    expect(result).toMatchObject({
      kind: "forge-release-reconcile",
      observation: { attempts: 0, complete: false, stopped: "deadline" },
      run: { runId: 77, status: "in_progress" },
      status: "pending",
    });
    expect(registryCalled).toBe(false);
    expect(clock.now() - 1_700_000_000_000).toBe(10_000);
  });

  test("--no-wait clamps registry observation timeout to the remaining shared budget", async () => {
    let current = 1_700_000_000_000;
    const fetchMock = (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("https://api.github.com/")) {
        current += 4000;
        return Promise.resolve(
          Response.json({
            conclusion: "success",
            html_url: "https://github.com/outfitter-dev/forge/actions/runs/78",
            id: 78,
            status: "completed",
          })
        );
      }
      return Promise.resolve(Response.json(matchingPackument()));
    };

    const result = await reconcileRelease(
      {
        authorization,
        noWait: true,
        runId: 78,
        timeoutMs: 10_000,
        token: "ghs_test",
      },
      {
        fetch: fetchMock,
        now: () => current,
        sleep: () => Promise.resolve(),
      }
    );

    expect(result).toMatchObject({
      kind: "forge-release-reconcile",
      observation: {
        attempts: 1,
        complete: true,
        policy: { maxAttempts: 1, timeoutMs: 6000 },
      },
      status: "published",
    });
  });

  test("rejects invalid programmatic delay options", async () => {
    const io = {
      fetch: noopFetch,
      now: () => 1_700_000_000_000,
      sleep: () => Promise.resolve(),
    };
    expect(
      await reconcileRelease({ authorization, initialDelayMs: 0 }, io)
    ).toMatchObject({ kind: "forge-release-reconcile-input-error" });
    expect(
      await reconcileRelease(
        { authorization, initialDelayMs: 5000, maxDelayMs: 1000 },
        io
      )
    ).toMatchObject({ kind: "forge-release-reconcile-input-error" });
  });
});

describe("runReleaseReconcile and CLI exit codes", () => {
  let tempDir = "";
  let authPath = "";

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "forge-release-reconcile-"));
    authPath = path.join(tempDir, "authorization.json");
    await writeFile(authPath, JSON.stringify(authorization));
  });

  afterEach(async () => {
    await rm(tempDir, { force: true, recursive: true });
  });

  test("rejects missing token when --run-id is given, bad flags, and invalid authorization", async () => {
    expect(
      await runReleaseReconcile(
        ["reconcile", authPath, "--run-id", "42"],
        noopRuntime({})
      )
    ).toMatchObject({
      diagnostic: "Missing FORGE_RELEASE_GITHUB_TOKEN",
      kind: "forge-release-reconcile-input-error",
    });

    expect(
      await runReleaseReconcile(
        ["reconcile", authPath, "--registry", "http://registry.npmjs.org"],
        noopRuntime()
      )
    ).toMatchObject({ kind: "forge-release-reconcile-input-error" });

    expect(
      await runReleaseReconcile(
        ["reconcile", authPath, "--max-attempts", "0"],
        noopRuntime()
      )
    ).toMatchObject({ kind: "forge-release-reconcile-input-error" });

    expect(
      await runReleaseReconcile(
        ["reconcile", path.join(tempDir, "missing.json")],
        noopRuntime()
      )
    ).toMatchObject({ kind: "forge-release-reconcile-input-error" });

    const invalidAuthPath = path.join(tempDir, "bad-auth.json");
    await writeFile(invalidAuthPath, JSON.stringify({ nope: true }));
    expect(
      await runReleaseReconcile(["reconcile", invalidAuthPath], noopRuntime())
    ).toMatchObject({ kind: "forge-release-reconcile-input-error" });
  });

  test("CLI exits 0 for published, 1 for pending/blocked, and 2 for unusable input", async () => {
    let mode: "published" | "missing" | "conflict" = "published";
    const server = Bun.serve({
      fetch() {
        if (mode === "missing") {
          return new Response("Not Found", { status: 404 });
        }
        if (mode === "conflict") {
          return Response.json(
            matchingPackument({ integrity: otherIntegrity })
          );
        }
        return Response.json(matchingPackument());
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    const registryUrl = `http://127.0.0.1:${server.port}`;
    const cli = path.join(import.meta.dir, "../src/forge-cli.ts");
    const run = async (extraArgs: string[]) => {
      const child = Bun.spawn(
        [
          process.execPath,
          cli,
          "release",
          "reconcile",
          authPath,
          "--registry",
          registryUrl,
          "--no-wait",
          ...extraArgs,
        ],
        {
          env: { PATH: process.env.PATH ?? "" },
          stderr: "pipe",
          stdin: "ignore",
          stdout: "pipe",
        }
      );
      const [exitCode, stdout] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
      ]);
      return { exitCode, stdout };
    };
    try {
      mode = "published";
      const ok = await run([]);
      expect(ok.exitCode).toBe(0);
      expect(JSON.parse(ok.stdout)).toMatchObject({
        kind: "forge-release-reconcile",
        status: "published",
      });

      mode = "missing";
      const pending = await run([]);
      expect(pending.exitCode).toBe(1);
      expect(JSON.parse(pending.stdout)).toMatchObject({
        kind: "forge-release-reconcile",
        status: "pending",
      });

      mode = "conflict";
      const blocked = await run([]);
      expect(blocked.exitCode).toBe(1);
      expect(JSON.parse(blocked.stdout)).toMatchObject({
        kind: "forge-release-reconcile",
        status: "blocked",
      });

      const missingToken = await run(["--run-id", "123"]);
      expect(missingToken.exitCode).toBe(2);
      expect(JSON.parse(missingToken.stdout)).toMatchObject({
        kind: "forge-release-reconcile-input-error",
      });
    } finally {
      await server.stop(true);
    }
  });
});
