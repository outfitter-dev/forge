import { expect, setSystemTime } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  cpSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { exitCodeOf, parseResult } from "@ropes/core";

import { normalizeCheckReceipts } from "../src/normalize-check-receipts.ts";
import { markdownReport } from "../src/ropes-markdown-report.ts";
import { runCheck } from "../src/run-check.ts";

const before = "2099-01-31T23:59:59.999Z";
const deadline = "2099-02-01T00:00:00.000Z";
const rule = "config/tsconfig-extends";
const policy = `pilot = 0
include = ["tsconfig.json"]
[rules]
enabled = true
packs = ["config"]
[rules.enforcement]
"${rule}" = "2099-02-01"
`;
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const root = mkdtempSync(path.join(tmpdir(), "forge-ropes-expiry-"));
const git = (...args: string[]) => {
  const child = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: {
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      PATH: process.env.PATH,
    },
  });
  expect(child.exitCode).toBe(0);
  return child.stdout.toString().trim();
};
const resultFile = path.join(import.meta.dir, "ropes-result.json");
const runner = path.join(import.meta.dir, "run-ropes.ts");
writeFileSync(
  runner,
  `import {setSystemTime} from "bun:test";
import {check,exitCodeOf} from "@ropes/core";
import {renderJson} from "@ropes/core/render";
setSystemTime(new Date(process.env.ROPES_CLOCK!));
const result = await check({cwd:process.cwd(),paths:["tsconfig.json"],strict:true,
...(process.env.ROPES_PREVIEW === "yes" ? {at:process.env.ROPES_CLOCK} : {})});
if(!result.ok) throw new Error(result.error);
await Bun.write(${JSON.stringify(resultFile)}, renderJson(result.value));
process.exitCode=exitCodeOf(result.value);
`
);
writeFileSync(path.join(root, "mise.toml"), '[tools]\n"ast-grep" = "0.51.3"\n');
const cliManifest: unknown = JSON.parse(
  readFileSync(
    path.join(import.meta.dir, "../node_modules/@ropes/cli/package.json"),
    "utf-8"
  )
);
if (
  typeof cliManifest !== "object" ||
  cliManifest === null ||
  !("version" in cliManifest) ||
  typeof cliManifest.version !== "string"
) {
  throw new TypeError("Ropes CLI manifest must declare a version");
}
const facts = JSON.stringify({
  dependencies: { typescript: "5.0.4" },
  devDependencies: { "@ropes/cli": cliManifest.version },
});
writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
cpSync(
  path.join(import.meta.dir, "../node_modules"),
  path.join(root, "node_modules"),
  { recursive: true }
);
writeFileSync(path.join(root, "ropes.toml"), policy);
writeFileSync(path.join(root, "tsconfig.json"), "{}\n");
writeFileSync(path.join(root, "package.json"), facts);
writeFileSync(
  path.join(root, "forge.json"),
  JSON.stringify({
    check: {
      command: [process.execPath, runner],
      id: "ropes",
    },
    repository: "fixture/ropes-expiry",
    schemaVersion: 1,
  })
);
git("init", "-q");
git("add", ".");
git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "Controlled source");
const head = git("rev-parse", "HEAD");
const tree = git("rev-parse", "HEAD^{tree}");
const digestFile = (name: string) =>
  existsSync(path.join(root, name))
    ? hash(readFileSync(path.join(root, name), "utf-8"))
    : null;
const captures: unknown[] = [];
const evaluate = async (at: string, simulated = false) => {
  setSystemTime(new Date(at));
  process.env.ROPES_CLOCK = at;
  process.env.ROPES_PREVIEW = simulated ? "yes" : "no";
  rmSync(resultFile, { force: true });
  const policyBefore = digestFile("ropes.toml");
  const factsBefore = digestFile("package.json");
  const receipt = await runCheck(root, path.join(root, "forge.json"), head);
  const result: unknown = JSON.parse(readFileSync(resultFile, "utf-8"));
  const parsed = parseResult(result);
  if (!parsed.ok) {
    throw new Error(JSON.stringify(parsed.error));
  }
  expect(receipt.exitCode).toBe(exitCodeOf(parsed.value));
  expect(policyBefore).toBe(digestFile("ropes.toml"));
  expect(factsBefore).toBe(digestFile("package.json"));
  const capture = {
    facts: factsBefore,
    policy: policyBefore,
    receipt,
    result: parsed.value,
  };
  captures.push(capture);
  return capture;
};
const earlyCapture = await evaluate(before);
const { result: early, receipt } = earlyCapture;
expect(receipt.evidence).toBe("stable");
expect(receipt.sourceBefore?.tree).toBe(tree);
expect(receipt.sourceBefore?.mergeBase).toBe(head);
const normalize = (record: { receipt: typeof earlyCapture.receipt }) =>
  normalizeCheckReceipts([record.receipt], {
    checks: { build: "ropes", lint: "ropes", test: "ropes" },
    provenance: { producer: "controlled-local", runtimeFingerprint: "fixture" },
    pullRequest: 1,
  });
const normalized = normalize(earlyCapture);
expect(normalized.rejected).toEqual([]);
expect(normalized.checks).toHaveLength(3);
expect(normalized.checks.every(({ state }) => state === "passed")).toBe(true);
expect(early.schemaVersion).toBe(8);
expect(exitCodeOf(early)).toBe(0);
expect(early.plan.evaluation).toEqual({
  at: before,
  nextTransitionAt: deadline,
  simulated: false,
});
expect(early.steps.flatMap(({ findings }) => findings)).toMatchObject([
  { enforcement: { level: "advisory" }, rule },
]);
expect(markdownReport(JSON.stringify(early), 0)).toContain("Exit code 0");

// This controlled binding belongs to the proof, outside production gate policy.
const binding = {
  base: head,
  facts: hash(facts),
  policy: hash(policy),
  selection: ["tsconfig.json"],
  steps: ["tsconfig.json:ast-grep"],
  tree,
};
interface CoverageResult {
  plan: {
    paths: readonly {
      path: string;
      steps: readonly { adapter: string }[];
    }[];
  };
  steps: readonly { adapter: string; path: string }[];
}

const completeCoverage = (result: CoverageResult) => {
  const completed: string[] = [];
  for (const step of result.steps) {
    completed.push(`${step.path}:${step.adapter}`);
  }
  completed.sort();
  const planned: string[] = [];
  for (const entry of result.plan.paths) {
    for (const step of entry.steps) {
      planned.push(`${entry.path}:${step.adapter}`);
    }
  }
  planned.sort();
  return (
    JSON.stringify(completed) === JSON.stringify(binding.steps) &&
    JSON.stringify(planned) === JSON.stringify(binding.steps)
  );
};
type Capture = Omit<typeof earlyCapture, "result"> & { result: unknown };
const qualifies = (capture: Capture, now: string) => {
  const parsed = parseResult(capture.result);
  const evidence = normalize(capture);
  const source = capture.receipt.sourceAfter ?? {
    base: null,
    mergeBase: null,
    tree: null,
  };
  if (
    !parsed.ok ||
    capture.policy !== binding.policy ||
    capture.facts !== binding.facts ||
    JSON.stringify([source.tree, source.base, source.mergeBase]) !==
      JSON.stringify([binding.tree, binding.base, binding.base]) ||
    evidence.rejected.length !== 0 ||
    evidence.checks.length !== 3 ||
    !evidence.checks.every(({ state }) => state === "passed")
  ) {
    return false;
  }
  const result = parsed.value;
  const clock = result.plan.evaluation;
  return (
    clock !== undefined &&
    !clock.simulated &&
    clock.at <= now &&
    capture.receipt.startedAt <= clock.at &&
    capture.receipt.finishedAt !== null &&
    clock.at <= capture.receipt.finishedAt &&
    (clock.nextTransitionAt === undefined || now < clock.nextTransitionAt) &&
    JSON.stringify(result.plan.selection) ===
      JSON.stringify({ kind: "paths", paths: binding.selection }) &&
    completeCoverage(result) &&
    exitCodeOf(result) === capture.receipt.exitCode &&
    exitCodeOf(result) === 0
  );
};
expect(qualifies(earlyCapture, before)).toBe(true);
expect(qualifies(earlyCapture, deadline)).toBe(false);
expect(qualifies(earlyCapture, "2099-01-01T00:00:00.000Z")).toBe(false);
expect(
  qualifies(
    { ...earlyCapture, result: { ...early, schemaVersion: 999 } },
    before
  )
).toBe(false);
expect(
  qualifies({ ...earlyCapture, result: { ...early, steps: [] } }, before)
).toBe(false);
expect(
  qualifies(
    {
      ...earlyCapture,
      result: {
        ...early,
        steps: early.steps.map((step) => ({
          ...step,
          adapter: "unrelated-adapter",
        })),
      },
    },
    before
  )
).toBe(false);
expect(qualifies({ ...earlyCapture, facts: null }, before)).toBe(false);
expect(qualifies({ ...earlyCapture, policy: null }, before)).toBe(false);
expect(
  qualifies(
    { ...earlyCapture, receipt: { ...receipt, sourceAfter: null } },
    before
  )
).toBe(false);
expect(qualifies(await evaluate(before, true), before)).toBe(false);
expect(
  qualifies(
    { ...earlyCapture, facts: hash(facts.replace("5.0.4", "5.1.0")) },
    before
  )
).toBe(false);
expect(
  qualifies(
    {
      ...earlyCapture,
      policy: hash(policy.replace("2099-02-01", "2099-03-01")),
    },
    before
  )
).toBe(false);
const cli = Bun.spawnSync(
  [
    process.execPath,
    path.join(import.meta.dir, "../node_modules/.bin/rope"),
    "check",
    "tsconfig.json",
    "--json",
    "--strict",
    "--at",
    deadline,
  ],
  { cwd: root, env: { PATH: process.env.PATH } }
);
if (cli.exitCode !== 1) {
  throw new Error(cli.stderr.toString() + cli.stdout.toString());
}
expect(cli.exitCode).toBe(1);
const cliParsed = parseResult(JSON.parse(cli.stdout.toString()));
expect(cliParsed.ok).toBe(true);
if (!cliParsed.ok) {
  throw new Error(JSON.stringify(cliParsed.error));
}
expect(completeCoverage(cliParsed.value)).toBe(true);
expect(markdownReport(cli.stdout.toString(), cli.exitCode)).toContain(
  "Exit code 1"
);
const lateCapture = await evaluate(deadline);
const late = lateCapture.result;
expect(exitCodeOf(late)).toBe(1);
expect(late.steps.flatMap(({ findings }) => findings)).toMatchObject([
  { enforcement: { level: "blocking" }, rule },
]);
expect(markdownReport(JSON.stringify(late), 1)).toContain("Exit code 1");
expect(qualifies(lateCapture, deadline)).toBe(false);
expect(git("rev-parse", "HEAD^{tree}")).toBe(tree);
expect(git("status", "--porcelain")).toBe("");
const previewPolicy = async (proposal: string) => {
  writeFileSync(path.join(root, "ropes.toml"), proposal);
  const preview = await evaluate(deadline, true);
  expect(exitCodeOf(preview.result)).toBe(0);
  expect(qualifies(preview, deadline)).toBe(false);
  writeFileSync(path.join(root, "ropes.toml"), policy);
  const protectedResult = await evaluate(deadline);
  expect(exitCodeOf(protectedResult.result)).toBe(1);
};
await previewPolicy(policy.replace("2099-02-01", "2099-03-01"));
await previewPolicy(policy.replace('packs = ["config"]', "packs = []"));
writeFileSync(path.join(root, "tsconfig.json"), '{"extends":"./base.json"}\n');
const repaired = await evaluate(deadline);
expect(exitCodeOf(repaired.result)).toBe(0);
expect(qualifies(repaired, deadline)).toBe(false);
writeFileSync(path.join(root, "package.json"), facts.replace("5.0.4", "5.1.0"));
const changedFacts = await evaluate(deadline);
expect(changedFacts.facts).not.toBe(binding.facts);
expect(exitCodeOf(changedFacts.result)).toBe(0);
expect(qualifies(changedFacts, deadline)).toBe(false);
rmSync(path.join(root, "package.json"));
const missingFacts = await evaluate(deadline);
expect(missingFacts.facts).toBeNull();
expect(qualifies(missingFacts, deadline)).toBe(false);
writeFileSync(path.join(root, "package.json"), facts);
rmSync(path.join(root, "ropes.toml"));
const missingPolicy = await evaluate(deadline);
expect(missingPolicy.policy).toBeNull();
expect(qualifies(missingPolicy, deadline)).toBe(false);
writeFileSync(
  path.join(import.meta.dir, "proof.json"),
  JSON.stringify({ binding, captures }, null, 2)
);
setSystemTime();
console.log(
  JSON.stringify({
    assertions:
      "deadline expiry, v8 rendering, scope, simulation, policy, facts, source",
    base: head,
    integration: "controlled local Forge consumer; injected clock",
    receipt: receipt?.receiptId,
    tree,
  })
);
