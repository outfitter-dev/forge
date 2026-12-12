import { createPrivateKey } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";

import type { AuthorizationClaimDecision } from "./release-authorization-types.ts";
import { dispatchRelease, dispatchTargetUsable } from "./release-dispatch.ts";
import type { ReleaseDispatchOutcome } from "./release-dispatch.ts";
import {
  claimAndRecordReleaseAuthorization,
  ReleaseLedgerError,
} from "./release-ledger-store.ts";
import {
  RELEASE_SIGNING_KEY_TYPE,
  signReleaseDigest,
} from "./release-signature.ts";

export const RELEASE_START_SYNOPSIS =
  "forge release start <authorization.json> --state <directory> --signing-key <key.pem> --package-dir <directory> --ref <branch>";

const FLAGS = ["--state", "--signing-key", "--package-dir", "--ref"];

export interface ReleaseDispatchDocument {
  kind: "forge-release-start";
  schemaVersion: 1;
  claim: AuthorizationClaimDecision;
  /** `null` when the claim was refused and nothing was dispatched. */
  dispatch: ReleaseDispatchOutcome | null;
}

interface ReleaseDispatchInputError {
  diagnostic: string;
  kind: "forge-release-start-input-error";
  schemaVersion: 1;
}

const inputError = (diagnostic: string): ReleaseDispatchInputError => ({
  diagnostic,
  kind: "forge-release-start-input-error",
  schemaVersion: 1,
});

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

const readInputs = async (
  authorizationPath: string,
  keyPath: string
): Promise<{ authorization: unknown; key: KeyObject } | null> => {
  try {
    const authorization: unknown = JSON.parse(
      await readFile(authorizationPath, "utf-8")
    );
    const key = createPrivateKey(await readFile(keyPath, "utf-8"));
    return key.asymmetricKeyType === RELEASE_SIGNING_KEY_TYPE
      ? { authorization, key }
      : null;
  } catch {
    return null;
  }
};

export interface ReleaseDispatchRuntime {
  env: Record<string, string | undefined>;
  fetch: typeof globalThis.fetch;
  now: () => Date;
}

/**
 * Claims one authorization, records it, signs its digest and dispatches the
 * publisher workflow once. A refused claim dispatches nothing. A claim that
 * was recorded is spent even if the dispatch then fails: issue a new
 * authorization with a new release id rather than running this again.
 */
export const runReleaseDispatch = async (
  args: string[],
  runtime: ReleaseDispatchRuntime
): Promise<ReleaseDispatchDocument | ReleaseDispatchInputError> => {
  const [operation, authorizationPath, ...rest] = args;
  const flags = parseFlags(rest);
  if (
    operation !== "start" ||
    authorizationPath === undefined ||
    authorizationPath.length === 0 ||
    authorizationPath.startsWith("--") ||
    flags === null
  ) {
    return inputError(`Usage: ${RELEASE_START_SYNOPSIS}`);
  }
  if (
    !dispatchTargetUsable(
      flags.get("--package-dir") ?? "",
      flags.get("--ref") ?? ""
    )
  ) {
    return inputError("--package-dir or --ref is not usable");
  }
  const token = runtime.env.FORGE_RELEASE_GITHUB_TOKEN;
  if (token === undefined || token.length === 0) {
    return inputError("Missing FORGE_RELEASE_GITHUB_TOKEN");
  }
  const inputs = await readInputs(
    authorizationPath,
    flags.get("--signing-key") ?? ""
  );
  if (inputs === null) {
    return inputError(
      "Unable to read the authorization or an ML-DSA-65 signing key"
    );
  }
  let claim: AuthorizationClaimDecision;
  try {
    claim = await claimAndRecordReleaseAuthorization(
      flags.get("--state") ?? "",
      // The claim validates the decoded authorization and owns its diagnostics.
      inputs.authorization as Parameters<
        typeof claimAndRecordReleaseAuthorization
      >[1],
      `${runtime.now().toISOString().slice(0, 19)}Z`
    );
  } catch (error) {
    if (error instanceof ReleaseLedgerError) {
      return inputError(`Release ledger: ${error.code}: ${error.message}`);
    }
    throw error;
  }
  const base = {
    claim,
    kind: "forge-release-start" as const,
    schemaVersion: 1 as const,
  };
  if (claim.decision !== "claim") {
    return { ...base, dispatch: null };
  }
  // The claim is recorded: from here every outcome is reported, never thrown.
  let signature: string;
  try {
    signature = signReleaseDigest(claim.digest, inputs.key);
  } catch {
    return {
      ...base,
      dispatch: { message: "could not sign the digest", status: "not-sent" },
    };
  }
  const dispatch = await dispatchRelease({
    claim,
    fetch: runtime.fetch,
    packageDirectory: flags.get("--package-dir") ?? "",
    ref: flags.get("--ref") ?? "",
    signature,
    timeoutMs: 30_000,
    token,
  });
  return { ...base, dispatch };
};
