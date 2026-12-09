import type { CheckSandboxContext } from "./evidence-types.ts";

export const TOOLCHAIN_NAMES = ["bun"] as const;
export type ToolchainName = (typeof TOOLCHAIN_NAMES)[number];

export interface CheckRequirements {
  os: "linux" | "darwin";
  arch: "x64" | "arm64";
  toolchains: ToolchainName[];
}

export interface DeclaredCheck {
  id: string;
  command: string[];
}

export interface ProjectCheckV2 extends DeclaredCheck {
  requires: CheckRequirements;
}

export interface ProjectConfigV1 {
  schemaVersion: 1;
  repository: string;
  check: DeclaredCheck;
}

export interface ProjectConfigV2 {
  schemaVersion: 2;
  repository: string;
  checks: ProjectCheckV2[];
}

export type ProjectConfig = ProjectConfigV1 | ProjectConfigV2;

/** Current observations refuse submodules and assume-unchanged/skip-worktree entries. */
export interface CheckSource {
  head: string;
  tree: string;
  base: string | null;
  mergeBase: string | null;
  worktreeDigest: string;
  indexDigest: string;
  dirty: boolean;
  untracked: number;
  coverage: "tracked-and-nonignored-untracked";
}

/** Issued outside project execution, then correlated with protected capture. */
export interface CheckRoute {
  id: string;
  jobId: string;
  attemptId: string;
}

export interface CheckReceipt {
  schemaVersion: 1;
  kind: "forge-check";
  receiptId: string;
  recording: { state: "persisted" | "failed"; path: string | null };
  repository: string | null;
  check: { id: string; commandDigest: string } | null;
  configBefore: string | null;
  configAfter: string | null;
  sourceBefore: CheckSource | null;
  sourceAfter: CheckSource | null;
  runtime: { bun: string; platform: string; arch: string };
  /** Absent only on historical receipts and local, unadmitted observations. */
  route?: CheckRoute;
  sandbox?: CheckSandboxContext;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  admission: "not-started" | "started" | "unknown";
  completion: "observed" | "unknown";
  outcome: "passed" | "failed" | "canceled" | "not-run" | "unknown";
  exitCode: number | null;
  signal: string | null;
  cancellation: "SIGINT" | "SIGTERM" | null;
  evidence: "stable" | "changed" | "unknown";
  diagnostic: string;
  cause: "unclassified";
}
