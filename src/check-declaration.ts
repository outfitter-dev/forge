import { TOOLCHAIN_NAMES } from "./check-types.ts";
import type {
  CheckRequirements,
  DeclaredCheck,
  ProjectCheckV2,
  ProjectConfig,
  ToolchainName,
} from "./check-types.ts";

export const MAX_DECLARED_CHECKS = 64;
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const keys = (value: Record<string, unknown>, expected: string[]): boolean =>
  Object.keys(value).length === expected.length &&
  expected.every((key) => Object.hasOwn(value, key));
const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[\w./-]{1,200}$/u.test(value);
const checkId = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u.test(value);
const toolchains: ReadonlySet<string> = new Set(TOOLCHAIN_NAMES);
const toolchain = (value: unknown): value is ToolchainName =>
  typeof value === "string" && toolchains.has(value);
const invalid = (): never => {
  throw new Error("Invalid project configuration");
};

const command = (value: unknown): string[] => {
  if (!Array.isArray(value) || value.length === 0 || value.length > 128) {
    return invalid();
  }
  const args = Array.from(value, (arg: unknown) => arg);
  if (
    !args.every(
      (arg): arg is string =>
        typeof arg === "string" && arg.length <= 8192 && !arg.includes("\0")
    ) ||
    args[0] === ""
  ) {
    return invalid();
  }
  return args;
};

const requirements = (value: unknown): CheckRequirements => {
  if (!object(value) || !keys(value, ["os", "arch", "toolchains"])) {
    return invalid();
  }
  const { os, arch, toolchains: names } = value;
  if (
    (os !== "linux" && os !== "darwin") ||
    (arch !== "x64" && arch !== "arm64") ||
    !Array.isArray(names)
  ) {
    return invalid();
  }
  const selected = Array.from(names, (entry: unknown) => entry);
  if (
    selected.length > TOOLCHAIN_NAMES.length ||
    !selected.every(toolchain) ||
    new Set(selected).size !== selected.length
  ) {
    return invalid();
  }
  return { arch, os, toolchains: selected };
};

const declaredV2 = (value: unknown): ProjectCheckV2 => {
  if (
    !object(value) ||
    !keys(value, ["id", "command", "requires"]) ||
    !checkId(value.id)
  ) {
    return invalid();
  }
  return {
    command: command(value.command),
    id: value.id,
    requires: requirements(value.requires),
  };
};

/** Validates product declarations without resolving a route or granting execution authority. */
export const parseProjectConfig = (value: unknown): ProjectConfig => {
  if (!object(value) || !identifier(value.repository)) {
    return invalid();
  }
  if (value.schemaVersion === 1) {
    if (
      !keys(value, ["schemaVersion", "repository", "check"]) ||
      !object(value.check) ||
      !keys(value.check, ["id", "command"]) ||
      !identifier(value.check.id)
    ) {
      return invalid();
    }
    return {
      check: { command: command(value.check.command), id: value.check.id },
      repository: value.repository,
      schemaVersion: 1,
    };
  }
  if (
    value.schemaVersion !== 2 ||
    !keys(value, ["schemaVersion", "repository", "checks"]) ||
    !/^[\w.-]+\/[\w.-]+$/u.test(value.repository) ||
    !Array.isArray(value.checks) ||
    value.checks.length === 0 ||
    value.checks.length > MAX_DECLARED_CHECKS
  ) {
    return invalid();
  }
  const checks = Array.from(value.checks, declaredV2);
  if (new Set(checks.map((check) => check.id)).size !== checks.length) {
    return invalid();
  }
  return { checks, repository: value.repository, schemaVersion: 2 };
};

type CheckSelectionDiagnostic =
  | "check-selection-required"
  | "check-id-not-found";
export class CheckSelectionError extends Error {
  readonly diagnostic: CheckSelectionDiagnostic;
  constructor(diagnostic: CheckSelectionDiagnostic) {
    super(diagnostic);
    this.name = "CheckSelectionError";
    this.diagnostic = diagnostic;
  }
}

/** Runs no default aggregate or platform skip when more than one check is declared. */
export const selectCheck = (
  config: ProjectConfig,
  id?: string
): DeclaredCheck | ProjectCheckV2 => {
  const checks = config.schemaVersion === 1 ? [config.check] : config.checks;
  if (id !== undefined) {
    const selected = checks.find((check) => check.id === id);
    if (selected === undefined) {
      throw new CheckSelectionError("check-id-not-found");
    }
    return selected;
  }
  const [only] = checks;
  if (checks.length !== 1 || only === undefined) {
    throw new CheckSelectionError("check-selection-required");
  }
  return only;
};
