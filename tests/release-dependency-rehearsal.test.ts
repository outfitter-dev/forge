import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  prepareCanary,
  rehearseConsumer,
} from "../qualification/release-dependency.ts";
import { SLSA_PROVENANCE_PREDICATE_V1 } from "../src/release-reconcile.ts";

const hasNpm = Bun.which("npm") !== null && Bun.which("node") !== null;

test("an altered canary is rejected before any install or registry read", async () => {
  let reads = 0;
  await rejects(
    rehearseConsumer(
      { authorization: {}, bytes: Buffer.from("tampered") },
      () => {
        reads += 1;
        return Promise.resolve(Response.json({}));
      }
    ),
    /Unexpected canary/u
  );
  expect(reads).toBe(0);
});

test.skipIf(!hasNpm)(
  "a separate consumer checks both tarballs and re-reads the same edge on replay",
  async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "forge-y-"));
    try {
      const { authorization, bytes } = prepareCanary(directory);
      const { integrity, packageName, version } = authorization;
      const transferred = {
        authorization: structuredClone(authorization),
        bytes,
      };
      const calls: string[] = [];
      const replay = () =>
        rehearseConsumer(transferred, (input, init) => {
          const request = new Request(
            input instanceof Request ? input.url : input.toString(),
            init
          );
          expect(request.method).toBe("GET");
          expect(request.headers.has("authorization")).toBe(false);
          calls.push(request.url);
          if (calls.length === 1) {
            return Promise.resolve(new Response(null, { status: 404 }));
          }
          const dist = {
            attestations: {
              provenance: { predicateType: SLSA_PROVENANCE_PREDICATE_V1 },
            },
            integrity,
          };
          return Promise.resolve(
            Response.json({
              "dist-tags": { latest: version },
              name: packageName,
              versions: { [version]: { dist, name: packageName, version } },
            })
          );
        });
      expect(await replay()).toMatchObject({ decision: "pending" });
      const successful = await replay();
      expect(successful).toMatchObject({
        consumer: "forge-publish-canary",
        decision: "satisfied",
        dependent: { packageName: "@fixture/forge-dependent" },
        dryRun: true,
        result: { prerequisite: { publication: { integrity } } },
      });
      expect(await replay()).toMatchObject({
        decision: "satisfied",
        edge: successful.edge,
      });
      expect(calls).toHaveLength(3);
      expect(
        calls.every((url) =>
          url.startsWith(
            "https://registry.npmjs.org/@outfitter%2Fforge-publish-canary?forge_check="
          )
        )
      ).toBe(true);
      transferred.authorization.releaseId = "different";
      expect(await replay()).toMatchObject({ decision: "blocked" });
      expect(calls).toHaveLength(3);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  },
  30_000
);
