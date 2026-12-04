import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import {
  signReleaseDigest,
  verifyReleaseDigestSignature,
} from "../src/release-signature.ts";

const digest = `sha256-${"1".repeat(64)}`;
const keys = generateKeyPairSync("ml-dsa-65");
const pem = keys.publicKey.export({ format: "pem", type: "spki" }).toString();

describe("release digest signatures", () => {
  test("verifies Forge's signature over the exact digest", () => {
    const signature = signReleaseDigest(digest, keys.privateKey);
    expect(signature).toMatch(/^ml-dsa-65-/u);
    expect(verifyReleaseDigestSignature(digest, signature, pem)).toBe(true);
    expect(
      verifyReleaseDigestSignature(`sha256-${"2".repeat(64)}`, signature, pem)
    ).toBe(false);
  });

  test("refuses another key, a malformed signature or a non-ML-DSA-65 key", () => {
    const other = generateKeyPairSync("ml-dsa-65");
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const signature = signReleaseDigest(digest, other.privateKey);
    expect(verifyReleaseDigestSignature(digest, signature, pem)).toBe(false);
    expect(verifyReleaseDigestSignature(digest, "ml-dsa-65-xyz", pem)).toBe(
      false
    );
    expect(verifyReleaseDigestSignature(digest, signature, "not a key")).toBe(
      false
    );
    expect(
      verifyReleaseDigestSignature(
        digest,
        signature,
        rsa.publicKey.export({ format: "pem", type: "spki" }).toString()
      )
    ).toBe(false);
    expect(() => signReleaseDigest(digest, rsa.privateKey)).toThrow(TypeError);
    // Classical elliptic-curve keys are refused too, on both sides.
    const ed25519 = generateKeyPairSync("ed25519");
    expect(() => signReleaseDigest(digest, ed25519.privateKey)).toThrow(
      TypeError
    );
    expect(
      verifyReleaseDigestSignature(
        digest,
        signature,
        ed25519.publicKey.export({ format: "pem", type: "spki" }).toString()
      )
    ).toBe(false);
    expect(() => signReleaseDigest("sha256-x", keys.privateKey)).toThrow(
      TypeError
    );
  });
});
