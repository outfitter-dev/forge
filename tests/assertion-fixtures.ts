import type {
  GateReason,
  ReasonCode,
  ReviewFinding,
} from "../src/evidence-types.ts";
import { isRecord } from "../src/github-response.ts";

export const hasReason = (
  reasons: readonly GateReason[] | undefined,
  expected: { code?: ReasonCode; path?: string }
): boolean =>
  reasons?.some(
    (reason) =>
      (expected.code === undefined || reason.code === expected.code) &&
      (expected.path === undefined || reason.path === expected.path)
  ) ?? false;

export const hasFinding = (
  findings: readonly ReviewFinding[],
  expected: {
    id?: string;
    kind?: ReviewFinding["kind"];
    resolution?: null;
    reviewer?: string;
  }
): boolean =>
  findings.some(
    (finding) =>
      (expected.id === undefined || finding.id === expected.id) &&
      (expected.kind === undefined || finding.kind === expected.kind) &&
      (expected.resolution === undefined ||
        finding.resolution === expected.resolution) &&
      (expected.reviewer === undefined ||
        finding.reviewer === expected.reviewer)
  );

export const hasLog = (
  records: readonly unknown[],
  expected: { event: string; repository: string }
): boolean =>
  records.some(
    (record) =>
      isRecord(record) &&
      record.event === expected.event &&
      record.repository === expected.repository
  );
