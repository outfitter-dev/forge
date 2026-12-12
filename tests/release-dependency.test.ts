import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  checkReleaseDependency,
  claimReleaseAuthorization,
  releaseAuthorizationDigest,
  SLSA_PROVENANCE_PREDICATE_V1,
} from "../src/index.ts";
import type { ReleaseAuthorization, ReleaseReconcileIO } from "../src/index.ts";

const product = (name: string, revision: string): ReleaseAuthorization => ({
  expiresAt: "2026-12-12T12:00:00Z",
  integrity: `sha512-${createHash("sha512").update(name).digest("base64")}`,
  packageName: `@fixture/${name}`,
  publisher: {
    dispatcher: "forge-release[bot]",
    environment: "npm-forge",
    repository: `fixture/${name}`,
    workflowPath: ".github/workflows/npm-publish.yml",
    workflowSha: revision.repeat(40),
  },
  releaseId: `${name}-1`,
  sourceRepository: `fixture/${name}`,
  sourceSha: revision.repeat(40),
  tag: "latest",
  version: "1.0.0",
});

const x = product("app", "a");
const y = { ...product("library", "b"), expiresAt: "2026-12-12T11:50:00Z" };
const now = "2026-12-12T11:55:00Z";
const registry = "https://registry.example.org";
const edge = {
  dependentDigest: releaseAuthorizationDigest(x) ?? "",
  prerequisiteDigest: releaseAuthorizationDigest(y) ?? "",
  registry,
};
const input = { dependent: x, edge, prerequisite: y };

const packument = () => ({
  "dist-tags": { latest: y.version },
  name: y.packageName,
  versions: {
    [y.version]: {
      dist: {
        attestations: {
          provenance: { predicateType: SLSA_PROVENANCE_PREDICATE_V1 },
        },
        integrity: y.integrity,
      },
      name: y.packageName,
      version: y.version,
    },
  },
});

const offline = (read: (request: Request) => Response): ReleaseReconcileIO => ({
  fetch: (url, init) => {
    const target = url instanceof Request ? url.url : url.toString();
    return Promise.resolve(read(new Request(target, init)));
  },
  now: () => Date.parse(now),
  sleep: () => {
    throw new Error("Expected a single observation");
  },
});

test("a missing callback and a restart after publication only read the pinned package", async () => {
  const requests: Request[] = [];
  let published = false;
  const io = offline((request) => {
    requests.push(request);
    return published
      ? Response.json(packument())
      : new Response(null, { status: 404 });
  });

  expect(await checkReleaseDependency(input, io)).toMatchObject({
    decision: "pending",
  });
  published = true;
  const replay = () => checkReleaseDependency(structuredClone(input), io);
  const recovered = await replay();
  expect(recovered).toMatchObject({
    decision: "satisfied",
    dependentDigest: edge.dependentDigest,
    prerequisite: {
      digest: edge.prerequisiteDigest,
      observation: { complete: true, provenanceVerification: "reference-only" },
      publication: {
        integrity: y.integrity,
        name: y.packageName,
        version: y.version,
      },
      registry,
      releaseId: y.releaseId,
      status: "published",
    },
  });
  // A duplicate notification rechecks Y.
  expect(await replay()).toEqual(recovered);
  expect(requests).toHaveLength(3);
  for (const request of requests) {
    expect(request.method).toBe("GET");
    expect(request.url).toStartWith(
      `${registry}/@fixture%2Flibrary?forge_check=`
    );
    expect(request.headers.get("cache-control")).toBe("no-cache");
    expect(request.headers.has("authorization")).toBe(false);
  }
});

test("a failed X needs a new claim and pin but can reuse the published Y", async () => {
  const calls: string[] = [];
  const io = offline((request) => {
    calls.push(request.url);
    return Response.json(packument());
  });
  expect(await checkReleaseDependency(input, io)).toMatchObject({
    decision: "satisfied",
  });
  const spent = [{ digest: edge.dependentDigest, releaseId: x.releaseId }];
  expect(claimReleaseAuthorization(x, spent, now)).toMatchObject({
    decision: "refuse",
    reason: "replayed",
  });
  const retry = { ...x, releaseId: "app-2" };
  const retryClaim = claimReleaseAuthorization(retry, spent, now);
  expect(retryClaim.decision).toBe("claim");
  const next = { ...input, dependent: retry };
  expect(await checkReleaseDependency(next, io)).toMatchObject({
    decision: "blocked",
  });
  expect(
    await checkReleaseDependency(
      {
        ...next,
        edge: { ...edge, dependentDigest: retryClaim.digest ?? "" },
      },
      io
    )
  ).toMatchObject({
    decision: "satisfied",
    dependentDigest: retryClaim.digest,
    prerequisite: { digest: edge.prerequisiteDigest },
  });
  expect(calls).toHaveLength(2);
  expect(calls.every((url) => url.includes("/@fixture%2Flibrary?"))).toBe(true);
});

test.each(["failure", "cancelled", "success"])(
  "publisher conclusion %s cannot substitute for fresh registry evidence",
  async (conclusion) => {
    const requests: Request[] = [];
    const run = { runId: 42, token: "read-only-fixture" };
    const options = { ...input, prerequisiteRun: run };
    let published = false;
    const io = offline((request) => {
      requests.push(request);
      if (request.url.startsWith("https://api.github.com/")) {
        return Response.json({
          conclusion,
          html_url: "https://github.com/fixture/library/actions/runs/42",
          id: run.runId,
          status: "completed",
        });
      }
      return published
        ? Response.json(packument())
        : new Response(null, { status: 404 });
    });

    expect(await checkReleaseDependency(options, io)).toMatchObject({
      decision: conclusion === "success" ? "pending" : "failed",
      prerequisite: { run: { conclusion, runId: run.runId } },
    });
    published = true;
    const recovered = await checkReleaseDependency(options, io);
    expect(recovered).toMatchObject({
      decision: "satisfied",
      prerequisite: { run: { conclusion }, status: "published" },
    });
    expect(JSON.stringify(recovered)).not.toContain(run.token);
    expect(requests).toHaveLength(4);
    for (const request of requests) {
      expect(request.method).toBe("GET");
      if (request.url.startsWith(registry)) {
        expect(request.headers.has("authorization")).toBe(false);
      } else {
        expect(request.url).toBe(
          "https://api.github.com/repos/fixture/library/actions/runs/42"
        );
      }
    }
  }
);

test("a prior success cannot mask a moved tag, conflicting tarball or missing provenance", async () => {
  const document = packument();
  const io = offline(() => Response.json(document));
  expect(await checkReleaseDependency(input, io)).toMatchObject({
    decision: "satisfied",
  });
  document["dist-tags"].latest = "2.0.0";
  expect(await checkReleaseDependency(input, io)).toMatchObject({
    decision: "pending",
  });
  document["dist-tags"].latest = y.version;
  const current = document.versions[y.version];
  if (!current) {
    throw new Error("Missing fixture version");
  }
  current.dist.integrity = x.integrity;
  expect(await checkReleaseDependency(input, io)).toMatchObject({
    decision: "blocked",
  });
  current.dist.integrity = y.integrity;
  Reflect.deleteProperty(current.dist, "attestations");
  expect(await checkReleaseDependency(input, io)).toMatchObject({
    decision: "pending",
  });
});

test("an unavailable registry blocks only the edge that depends on it", async () => {
  const other = product("other", "c");
  const otherRegistry = "https://unavailable.example.org";
  const io = offline((request) =>
    request.url.startsWith(otherRegistry)
      ? new Response(null, { status: 503 })
      : Response.json(packument())
  );
  const [blocked, satisfied] = await Promise.all([
    checkReleaseDependency(
      {
        ...input,
        dependent: other,
        edge: {
          ...edge,
          dependentDigest: releaseAuthorizationDigest(other) ?? "",
          registry: otherRegistry,
        },
      },
      io
    ),
    checkReleaseDependency(input, io),
  ]);
  expect(blocked).toMatchObject({
    decision: "blocked",
    prerequisite: { registry: otherRegistry, status: "blocked" },
  });
  expect(satisfied).toMatchObject({
    decision: "satisfied",
    dependentDigest: edge.dependentDigest,
  });
});

test("invalid, substituted and cross-wired releases are refused before any reads", async () => {
  let reads = 0;
  const io = offline(() => {
    reads += 1;
    return Response.json(packument());
  });
  const repin = (prerequisite: ReleaseAuthorization) => ({
    ...input,
    edge: {
      ...edge,
      prerequisiteDigest: releaseAuthorizationDigest(prerequisite) ?? "",
    },
    prerequisite,
  });
  const invalid = [
    { ...input, dependent: null },
    { ...input, dependent: { ...x, sourceSha: y.sourceSha } },
    { ...input, prerequisite: { ...y, status: "published" } },
    { ...input, prerequisite: { ...y, version: "1.0.1" } },
    { ...input, prerequisite: { ...y, integrity: x.integrity } },
    { ...input, prerequisite: { ...y, tag: "next" } },
    { ...input, prerequisite: { ...y, sourceRepository: "elsewhere/library" } },
    { ...input, edge: { ...edge, registry: "http://registry.example.org" } },
    repin({ ...y, publisher: x.publisher }),
    repin({ ...y, releaseId: x.releaseId }),
    repin({ ...y, packageName: x.packageName }),
    repin({
      ...y,
      publisher: { ...y.publisher, repository: "FIXTURE/App" },
      sourceRepository: "FIXTURE/App",
    }),
  ];
  const decisions = await Promise.all(
    invalid.map((item) => checkReleaseDependency(item, io))
  );
  for (const result of decisions) {
    expect(result).toMatchObject({
      decision: "blocked",
      kind: "forge-release-dependency-input-error",
    });
  }
  expect(reads).toBe(0);
});
