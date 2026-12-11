import { isRecord } from "../github-response.ts";
import type { GateEnv } from "./gate.ts";

const REPOSITORY_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const BUILDKITE_CONTEXT = /^buildkite\/[A-Za-z0-9._/-]+$/u;

const validRepositoryForOrg = (
  repository: string,
  organization: string
): boolean => {
  if (!REPOSITORY_NAME.test(repository)) {
    return false;
  }
  const [owner, name] = repository.split("/");
  if (
    owner !== organization ||
    name === undefined ||
    name === "." ||
    name === ".."
  ) {
    return false;
  }
  return true;
};

/**
 * Parses the configured repository -> Buildkite status context map.
 * When `FORGE_REPOSITORIES` is present, it must be valid JSON mapping exact
 * org-owned `owner/repo` names to `buildkite/<context>` strings; any malformed
 * entry fails closed across all repositories instead of falling back.
 */
export const configuredRepositories = (
  env: GateEnv
): ReadonlyMap<string, string> | null => {
  if (env.FORGE_REPOSITORIES === undefined) {
    return new Map([[env.FORGE_REPOSITORY, env.BUILDKITE_STATUS_CONTEXT]]);
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(env.FORGE_REPOSITORIES);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    return null;
  }
  const map = new Map<string, string>();
  const seenLower = new Set<string>();
  for (const [repository, context] of entries) {
    if (
      !validRepositoryForOrg(repository, env.GITHUB_ORGANIZATION) ||
      typeof context !== "string" ||
      !BUILDKITE_CONTEXT.test(context)
    ) {
      return null;
    }
    const lower = repository.toLowerCase();
    if (seenLower.has(lower)) {
      return null;
    }
    seenLower.add(lower);
    map.set(repository, context);
  }
  return map;
};

/**
 * Returns a repo-scoped `GateEnv` when `repository` is explicitly configured,
 * or `null` when the repository is unconfigured or the map is invalid.
 */
export const resolveRepositoryEnv = (
  env: GateEnv,
  repository: string
): GateEnv | null => {
  const configured = configuredRepositories(env);
  if (configured === null) {
    return null;
  }
  const context = configured.get(repository);
  if (context === undefined) {
    return null;
  }
  if (
    repository === env.FORGE_REPOSITORY &&
    context === env.BUILDKITE_STATUS_CONTEXT
  ) {
    return env;
  }
  return {
    ...env,
    BUILDKITE_STATUS_CONTEXT: context,
    FORGE_REPOSITORY: repository,
  };
};
