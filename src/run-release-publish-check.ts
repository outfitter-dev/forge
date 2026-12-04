import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import type {
  PublishDispatchDecision,
  PublishDispatchObservation,
  ReleaseAuthorization,
} from "./release-authorization-types.ts";
import { evaluatePublishDispatch } from "./release-authorization.ts";

export const RELEASE_PUBLISH_CHECK_SYNOPSIS =
  "forge release publish-check <authorization.json> --digest <sha256-…> --tarball <file.tgz> --manifest <package.json> --source-sha <commit>";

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

const FLAGS = ["--digest", "--tarball", "--manifest", "--source-sha"];

const parseFlags = (rest: string[]): Map<string, string> | null => {
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (
      !flag ||
      !FLAGS.includes(flag) ||
      values.has(flag) ||
      !value ||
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
    repository && workflowRef ? workflowPathOf(workflowRef, repository) : null;
  if (
    !repository ||
    !workflowPath ||
    !workflowSha ||
    !actor ||
    !environment ||
    !sourceRepository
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
    !authorizationPath ||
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
  try {
    authorization = JSON.parse(await readFile(authorizationPath, "utf-8"));
    manifest = JSON.parse(
      await readFile(flags.get("--manifest") ?? "", "utf-8")
    );
    tarball = await readFile(flags.get("--tarball") ?? "");
  } catch {
    return inputError("Unable to read the authorization, manifest or tarball");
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
  return evaluatePublishDispatch(
    authorization as ReleaseAuthorization,
    observation
  );
};
