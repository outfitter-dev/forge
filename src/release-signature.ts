import { createPublicKey, sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";

import { authorizationDigestPattern } from "./release-authorization-validation.ts";

/**
 * Forge signs each authorization digest it claims with an Ed25519 key only it
 * holds. The publisher workflow verifies the signature against the public key
 * committed in this repository, so whoever can dispatch the workflow still
 * cannot publish an authorization Forge did not issue.
 */

const SIGNATURE = /^ed25519-(?<body>[A-Za-z0-9+/]{86}==)$/u;

/** `ed25519-<base64>` over the digest's UTF-8 bytes. */
export const signReleaseDigest = (
  digest: string,
  privateKey: KeyObject
): string => {
  if (!authorizationDigestPattern.test(digest)) {
    throw new TypeError("digest: expected sha256-<64 hex>");
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new TypeError("privateKey: expected an Ed25519 key");
  }
  return `ed25519-${sign(null, Buffer.from(digest), privateKey).toString("base64")}`;
};

/** Whether `signature` is Forge's over `digest`. Anything malformed is `false`. */
export const verifyReleaseDigestSignature = (
  digest: string,
  signature: string,
  publicKeyPem: string
): boolean => {
  const body = SIGNATURE.exec(signature)?.groups?.body;
  if (body === undefined || !authorizationDigestPattern.test(digest)) {
    return false;
  }
  let key: KeyObject;
  try {
    key = createPublicKey(publicKeyPem);
  } catch {
    return false;
  }
  if (key.asymmetricKeyType !== "ed25519") {
    return false;
  }
  return verify(null, Buffer.from(digest), key, Buffer.from(body, "base64"));
};
