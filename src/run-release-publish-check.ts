import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import type {
  PublishDispatchDecision,
  PublishDispatchObservation,
  ReleaseAuthorization,
} from "./release-authorization-types.ts";
import { evaluatePublishDispatch } from "./release-authorization.ts";
import { verifyReleaseDigestSignature } from "./release-signature.ts";

export const RELEASE_PUBLISH_CHECK_SYNOPSIS =
  "forge release publish-check <authorization.json> --digest <sha256-…> --signature <ml-dsa-65-…> --public-key <key.pem> --tarball <file.tgz> --manifest <package.json> --source-sha <commit>";

interface PublishCheckInputError {
  diagnostic: string;
  kind: "forge-release-publish-check-input-error";
  schemaVersion: 1;
}

const inputError = (diagnostic: string): PublishCheckInputError => ({
  diagnostic,
  kind: "forge-release-publish-check-input-error",
  schemaVersion: 1,
});

const FLAGS = [
  "--digest",
  "--signature",
  "--public-key",
  "--tarball",
  "--manifest",
  "--source-sha",
];

const parseFlags = (rest: string[]): Map<string, string> | null => {
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (
      flag === undefined ||
      flag.length === 0 ||
      !FLAGS.includes(flag) ||
      values.has(flag) ||
      value === undefined ||
      value.length === 0 ||
      value.startsWith("--")
    ) {
      return null;
    }
    values.set(flag, value);
  }
  return values.size === FLAGS.length ? values : null;
};

/** `owner/repo/.github/workflows/x.yml@ref` → `.github/workflows/x.yml`. */
const workflowPathOf = (ref: string, repository: string): string | null => {
  const prefix = `${repository}/`;
  const at = ref.lastIndexOf("@");
  return ref.startsWith(prefix) && at > prefix.length
    ? ref.slice(prefix.length, at)
    : null;
};

/**
 * `publishConfig.tag`, `.registry` or a scoped `@scope:registry` could send the
 * release somewhere the authorization did not name.
 */
const overridesPublishTarget = (manifest: unknown): boolean => {
  if (manifest === null || typeof manifest !== "object") {
    return false;
  }
  const config: unknown = Reflect.get(manifest, "publishConfig");
  return (
    config !== null &&
    typeof config === "object" &&
    Object.keys(config).some((key) => key === "tag" || key.endsWith("registry"))
  );
};

const stringField = (value: unknown, key: string): string | null => {
  if (
    value === null ||
    typeof value !== "object" ||
    !Object.hasOwn(value, key)
  ) {
    return null;
  }
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : null;
};

interface RunEnvironment {
  actor: string;
  environment: string;
  repository: string;
  sourceRepository: string;
  workflowPath: string;
  workflowSha: string;
}

const runEnvironment = (
  env: Record<string, string | undefined>
): RunEnvironment | null => {
  const repository = env.GITHUB_REPOSITORY;
  const workflowRef = env.GITHUB_WORKFLOW_REF;
  const workflowSha = env.GITHUB_WORKFLOW_SHA;
  const actor = env.GITHUB_TRIGGERING_ACTOR;
  const environment = env.FORGE_PUBLISH_ENVIRONMENT;
  const sourceRepository = env.FORGE_SOURCE_REPOSITORY;
  const workflowPath =
    repository !== undefined &&
    repository.length > 0 &&
    workflowRef !== undefined &&
    workflowRef.length > 0
      ? workflowPathOf(workflowRef, repository)
      : null;
  if (
    repository === undefined ||
    repository.length === 0 ||
    workflowPath === null ||
    workflowPath.length === 0 ||
    workflowSha === undefined ||
    workflowSha.length === 0 ||
    actor === undefined ||
    actor.length === 0 ||
    environment === undefined ||
    environment.length === 0 ||
    sourceRepository === undefined ||
    sourceRepository.length === 0
  ) {
    return null;
  }
  return {
    actor,
    environment,
    repository,
    sourceRepository,
    workflowPath,
    workflowSha,
  };
};

/**
 * Two rules the pure evaluator cannot apply. The digest must carry Forge's
 * signature, because anyone who can dispatch the workflow can also write an
 * authorization and its digest. And the source must be the publisher's own
 * repository, because npm provenance names the repository that ran the
 * workflow and refuses a package that names another.
 */
const withRunRules = (
  decision: PublishDispatchDecision,
  observation: PublishDispatchObservation,
  signed: { publicKey: string; signature: string }
): PublishDispatchDecision => {
  const reasons = [...decision.reasons];
  if (
    !verifyReleaseDigestSignature(
      observation.digest,
      signed.signature,
      signed.publicKey
    )
  ) {
    reasons.push("signature-invalid");
  }
  if (
    observation.sourceRepository !== observation.publisherRepository &&
    !reasons.includes("source-mismatch")
  ) {
    reasons.push("source-mismatch");
  }
  return reasons.length === 0
    ? decision
    : { decision: "refuse", digest: decision.digest, reasons };
};

/**
 * The publisher workflow's last step before `npm publish`. It reads only what
 * the run itself observed: GitHub's run variables, the checked-out commit, the
 * packed tarball and its manifest. Forge's authorization and digest arrive as
 * separate dispatch inputs.
 */
export const runReleasePublishCheck = async (
  args: string[],
  env: Record<string, string | undefined>,
  now: () => Date
): Promise<PublishDispatchDecision | PublishCheckInputError> => {
  const [operation, authorizationPath, ...rest] = args;
  const flags = parseFlags(rest);
  if (
    operation !== "publish-check" ||
    authorizationPath === undefined ||
    authorizationPath.length === 0 ||
    authorizationPath.startsWith("--") ||
    flags === null
  ) {
    return inputError(`Usage: ${RELEASE_PUBLISH_CHECK_SYNOPSIS}`);
  }
  const run = runEnvironment(env);
  if (run === null) {
    return inputError("Missing GitHub run or Forge publish environment");
  }

  let authorization: unknown;
  let manifest: unknown;
  let tarball: Buffer;
  let publicKey: string;
  try {
    publicKey = await readFile(flags.get("--public-key") ?? "", "utf-8");
    authorization = JSON.parse(await readFile(authorizationPath, "utf-8"));
    manifest = JSON.parse(
      await readFile(flags.get("--manifest") ?? "", "utf-8")
    );
    tarball = await readFile(flags.get("--tarball") ?? "");
  } catch {
    return inputError(
      "Unable to read the authorization, public key, manifest or tarball"
    );
  }
  const packageName = stringField(manifest, "name");
  const version = stringField(manifest, "version");
  if (packageName === null || version === null) {
    return inputError("Manifest has no string name and version");
  }
  if (overridesPublishTarget(manifest)) {
    return inputError(
      "Manifest publishConfig may not set tag or registry; Forge's authorization chooses them"
    );
  }
  const tag = stringField(authorization, "tag") ?? "";
  const observation: PublishDispatchObservation = {
    digest: flags.get("--digest") ?? "",
    environment: run.environment,
    integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
    observedAt: `${now().toISOString().slice(0, 19)}Z`,
    packageName,
    publisherRepository: run.repository,
    sourceRepository: run.sourceRepository,
    sourceSha: flags.get("--source-sha") ?? "",
    // The run publishes with the authorized tag, so the tag is the one input it takes on trust.
    tag,
    triggeringActor: run.actor,
    version,
    workflowPath: run.workflowPath,
    workflowSha: run.workflowSha,
  };
  // The evaluator validates the decoded authorization and owns its diagnostics.
  const decision = evaluatePublishDispatch(
    authorization as ReleaseAuthorization,
    observation
  );
  return withRunRules(decision, observation, {
    publicKey,
    signature: flags.get("--signature") ?? "",
  });
};
