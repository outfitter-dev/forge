import { createPublicKey, sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";

import { authorizationDigestPattern } from "./release-authorization-validation.ts";

/**
 * Forge signs each authorization digest it claims with an ML-DSA-65 key
 * (FIPS 204, post-quantum) only it holds. The publisher workflow verifies the signature against the public key
 * committed in this repository, so whoever can dispatch the workflow still
 * cannot publish an authorization Forge did not issue.
 */

/** The key type Forge signs with. ML-DSA-65 signatures are 3309 bytes. */
export const RELEASE_SIGNING_KEY_TYPE = "ml-dsa-65";

/** `ml-dsa-65-<base64>`: 3309 bytes encode to 4412 characters with no padding. */
export const releaseSignaturePattern =
  /^ml-dsa-65-(?<body>[A-Za-z0-9+/]{4412})$/u;
/** `ml-dsa-65-<base64>` over the digest's UTF-8 bytes. */
export const signReleaseDigest = (
  digest: string,
  privateKey: KeyObject
): string => {
  if (!authorizationDigestPattern.test(digest)) {
    throw new TypeError("digest: expected sha256-<64 hex>");
  }
  if (privateKey.asymmetricKeyType !== RELEASE_SIGNING_KEY_TYPE) {
    throw new TypeError("privateKey: expected an ML-DSA-65 key");
  }
  return `${RELEASE_SIGNING_KEY_TYPE}-${sign(null, Buffer.from(digest), privateKey).toString("base64")}`;
};

/** Whether `signature` is Forge's over `digest`. Anything malformed is `false`. */
export const verifyReleaseDigestSignature = (
  digest: string,
  signature: string,
  publicKeyPem: string
): boolean => {
  const body = releaseSignaturePattern.exec(signature)?.groups?.body;
  if (body === undefined || !authorizationDigestPattern.test(digest)) {
    return false;
  }
  let key: KeyObject;
  try {
    key = createPublicKey(publicKeyPem);
  } catch {
    return false;
  }
  if (key.asymmetricKeyType !== RELEASE_SIGNING_KEY_TYPE) {
    return false;
  }
  return verify(null, Buffer.from(digest), key, Buffer.from(body, "base64"));
};
