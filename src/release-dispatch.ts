import type {
  AuthorizationClaimDecision,
  ReleaseAuthorization,
} from "./release-authorization-types.ts";
import { releaseSignaturePattern } from "./release-signature.ts";

/**
 * Starts the publisher workflow for one claimed authorization. It makes exactly
 * one request and never retries: the authorization is already spent, and a
 * second run with the same digest would pass the workflow's own check. When the
 * outcome is not known, Forge reconciles by reading the run list and the
 * registry, never by dispatching again. See `docs/release-publisher.md`.
 */

const ORIGIN = "https://api.github.com";
const API_VERSION = "2026-03-10";
const PACKAGE_DIRECTORY = /^(?:\.|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/u;
const REF = /^[A-Za-z0-9._/-]+$/u;

/** Git's branch name rules (`git check-ref-format --branch`) for the characters REF allows. */
const branchNameUsable = (ref: string): boolean =>
  REF.test(ref) &&
  ref !== "HEAD" &&
  !ref.includes("..") &&
  !ref.includes("//") &&
  !ref.startsWith("/") &&
  !ref.startsWith("-") &&
  !ref.endsWith("/") &&
  !ref.endsWith(".") &&
  ref
    .split("/")
    .every((part) => !part.startsWith(".") && !part.endsWith(".lock"));

type Claimed = Extract<AuthorizationClaimDecision, { decision: "claim" }>;

export interface ReleaseDispatchOptions {
  /** A `claim` from `claimAndRecordReleaseAuthorization`, already recorded. */
  claim: Claimed;
  /** `signReleaseDigest(claim.digest, key)`, from Forge's release key. */
  signature: string;
  /** The package's directory inside the source repository, `.` for its root. */
  packageDirectory: string;
  /** The branch the workflow runs from, normally the publisher's default branch. */
  ref: string;
  /** A token for the dispatcher the authorization names, with Actions write. */
  token: string;
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
}

export type ReleaseDispatchOutcome =
  | { status: "dispatched"; runId: number | null; htmlUrl: string | null }
  /** GitHub answered and refused. No run was started. */
  | { status: "refused"; httpStatus: number }
  /** No answer: a run may or may not have started. Reconcile; do not dispatch again. */
  | { status: "unknown" }
  /** Forge failed before sending anything. No run was started; the claim is spent. */
  | { status: "not-sent"; message: string };

export class ReleaseDispatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseDispatchError";
  }
}

/** Whether a package directory and ref can be sent. Check before claiming, so a typo never spends an authorization. */
export const dispatchTargetUsable = (
  packageDirectory: string,
  ref: string
): boolean =>
  PACKAGE_DIRECTORY.test(packageDirectory) &&
  // The workflow refuses any `..`, so Forge does too: a value it would refuse must not spend a claim.
  !packageDirectory.includes("..") &&
  branchNameUsable(ref);

const workflowFile = (authorization: ReleaseAuthorization): string => {
  const file = authorization.publisher.workflowPath.split("/").at(-1) ?? "";
  return encodeURIComponent(file);
};

/** The request Forge sends, without the token. Pure, so it can be checked. */
export const releaseDispatchRequest = (
  claim: Claimed,
  signature: string,
  packageDirectory: string,
  ref: string
): { url: string; body: string } => {
  if (
    !dispatchTargetUsable(packageDirectory, ref) ||
    !releaseSignaturePattern.test(signature)
  ) {
    throw new ReleaseDispatchError(
      "signature, packageDirectory or ref is not usable"
    );
  }
  const { authorization } = claim;
  return {
    body: JSON.stringify({
      inputs: {
        authorization: JSON.stringify(authorization),
        digest: claim.digest,
        package_dir: packageDirectory,
        signature,
      },
      ref,
      // Without it GitHub answers 204 and no run id.
      return_run_details: true,
    }),
    url: `${ORIGIN}/repos/${authorization.publisher.repository}/actions/workflows/${workflowFile(authorization)}/dispatches`,
  };
};

const runDetails = async (
  response: Response
): Promise<{ runId: number | null; htmlUrl: string | null }> => {
  if (response.status !== 200) {
    return { htmlUrl: null, runId: null };
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    return { htmlUrl: null, runId: null };
  }
  const runId: unknown =
    body !== null && typeof body === "object"
      ? Reflect.get(body, "workflow_run_id")
      : null;
  const htmlUrl: unknown =
    body !== null && typeof body === "object"
      ? Reflect.get(body, "html_url")
      : null;
  return {
    htmlUrl:
      typeof htmlUrl === "string" && htmlUrl.startsWith("https://github.com/")
        ? htmlUrl
        : null,
    runId:
      Number.isSafeInteger(runId) && Number(runId) > 0 ? Number(runId) : null,
  };
};

export const dispatchRelease = async (
  options: ReleaseDispatchOptions
): Promise<ReleaseDispatchOutcome> => {
  let request: { url: string; body: string };
  try {
    request = releaseDispatchRequest(
      options.claim,
      options.signature,
      options.packageDirectory,
      options.ref
    );
  } catch (error) {
    return {
      message: error instanceof Error ? error.message : "request not built",
      status: "not-sent",
    };
  }
  const { body, url } = request;
  let response: Response;
  try {
    response = await options.fetch(url, {
      body,
      cache: "no-store",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${options.token}`,
        "Content-Type": "application/json",
        "User-Agent": "forge",
        "X-GitHub-Api-Version": API_VERSION,
      },
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch {
    return { status: "unknown" };
  }
  if (response.status === 200 || response.status === 204) {
    return { status: "dispatched", ...(await runDetails(response)) };
  }
  // A server error may have started a run before it failed.
  return response.status >= 500
    ? { status: "unknown" }
    : { httpStatus: response.status, status: "refused" };
};
