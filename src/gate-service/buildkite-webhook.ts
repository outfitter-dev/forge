import { isRecord } from "../github-response.ts";

/** How far a delivery's signed timestamp may drift from the receiver clock. */
const MAX_SKEW_MS = 5 * 60_000;
const SIGNATURE =
  /^timestamp=(?<timestamp>\d{1,12}),\s*signature=(?<signature>[0-9a-f]{64})$/iu;
const encoder = new TextEncoder();

/** A verified Buildkite delivery. It only says which build to read. */
export type BuildkiteWakeUp =
  | { kind: "ping" }
  | { kind: "ignored"; event: string }
  | { kind: "build"; event: string; pipelineSlug: string; buildNumber: number };

export type BuildkiteDelivery =
  | { ok: true; wakeUp: BuildkiteWakeUp }
  | { ok: false; status: 400 | 401 | 503; error: string };

const hexBytes = (hex: string): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
};

type Refusal = Extract<BuildkiteDelivery, { ok: false }>;

const refuse = (status: Refusal["status"], error: string): Refusal => ({
  error,
  ok: false,
  status,
});

/** Checks the HMAC-SHA256 signature over `timestamp.body`. */
const verifySignature = async (
  header: string | null,
  body: ArrayBuffer,
  secret: string,
  now: number
): Promise<Refusal | null> => {
  const { signature, timestamp } = header?.match(SIGNATURE)?.groups ?? {};
  if (timestamp === undefined || signature === undefined) {
    return refuse(401, "signature did not verify");
  }
  if (Math.abs(now - Number(timestamp) * 1000) > MAX_SKEW_MS) {
    return refuse(401, "stale signature timestamp");
  }
  const prefix = encoder.encode(`${timestamp}.`);
  const signed = new Uint8Array(prefix.length + body.byteLength);
  signed.set(prefix);
  signed.set(new Uint8Array(body), prefix.length);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["verify"]
  );
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    hexBytes(signature),
    signed
  );
  return valid ? null : refuse(401, "signature did not verify");
};

const parseJson = (body: ArrayBuffer): unknown => {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
};

/** Names the build a verified payload points at. */
const wakeUpFor = (
  event: string,
  payload: Record<string, unknown>
): BuildkiteDelivery => {
  if (event === "ping") {
    return { ok: true, wakeUp: { kind: "ping" } };
  }
  if (event !== "build.finished" && event !== "job.finished") {
    return { ok: true, wakeUp: { event, kind: "ignored" } };
  }
  const buildNumber = isRecord(payload.build)
    ? payload.build.number
    : undefined;
  const pipelineSlug = isRecord(payload.pipeline)
    ? payload.pipeline.slug
    : undefined;
  if (
    typeof buildNumber !== "number" ||
    !Number.isSafeInteger(buildNumber) ||
    buildNumber < 1 ||
    typeof pipelineSlug !== "string"
  ) {
    return refuse(400, "missing build or pipeline");
  }
  return {
    ok: true,
    wakeUp: { buildNumber, event, kind: "build", pipelineSlug },
  };
};

/**
 * Verifies `X-Buildkite-Signature` and returns the build to read. Nothing in
 * the payload is trusted beyond that: the build record itself is read over
 * the REST API.
 */
export const readBuildkiteDelivery = async (
  headers: Headers,
  body: ArrayBuffer,
  secret: string | undefined,
  now: number
): Promise<BuildkiteDelivery> => {
  if (!secret) {
    return refuse(503, "buildkite webhook is not configured");
  }
  const refusal = await verifySignature(
    headers.get("x-buildkite-signature"),
    body,
    secret,
    now
  );
  if (refusal !== null) {
    return refusal;
  }
  const payload = parseJson(body);
  const event = headers.get("x-buildkite-event") ?? "";
  if (!isRecord(payload) || payload.event !== event) {
    return refuse(400, "invalid payload");
  }
  return wakeUpFor(event, payload);
};
