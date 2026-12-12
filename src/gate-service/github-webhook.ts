const encoder = new TextEncoder();

/** Checks GitHub's `X-Hub-Signature-256` header against the raw body. */
export const verifyGitHubSignature = async (
  secret: string | undefined,
  body: ArrayBuffer,
  header: string | null
): Promise<boolean> => {
  const hex =
    header?.startsWith("sha256=") === true
      ? header.slice("sha256=".length)
      : "";
  if (
    secret === undefined ||
    secret.length === 0 ||
    !/^[0-9a-f]{64}$/iu.test(hex)
  ) {
    return false;
  }
  const given = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) {
    given[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["verify"]
  );
  return await crypto.subtle.verify("HMAC", key, given, body);
};
