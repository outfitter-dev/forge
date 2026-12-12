import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

import type { CheckReceipt, CheckRoute } from "./check-types.ts";

export interface ProjectAdmission {
  head: string;
  repository: string;
  toolPath: string;
  /** Host-owned privilege boundary for every checkout tool and project command. */
  launcher?: string;
  /** Host-owned receipt directory outside the writable project checkout. */
  recordingRoot?: string;
  /** Independently prepared immutable dependencies at node_modules. */
  dependencyDirectory?: string;
  /** Supplied by protected orchestration, never project config or output. */
  route?: CheckRoute;
}

export const verifyProjectCheckout = (
  root: string,
  query: (args: string[]) => string,
  receipt: CheckReceipt,
  project: ProjectAdmission
): void => {
  const source = receipt.sourceBefore;
  const ignored = query([
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "-z",
  ])
    .split("\0")
    .filter(Boolean);
  const dependencies = project.dependencyDirectory;
  const link = path.join(root, "node_modules");
  const ignoredAllowed =
    dependencies !== undefined &&
    ignored.every(
      (name) => name === "node_modules" || name === "node_modules/"
    ) &&
    (lstatSync(link).isSymbolicLink() || lstatSync(link).isDirectory()) &&
    realpathSync(link) === realpathSync(dependencies);
  if (
    source === null ||
    source.base === null ||
    source.base === "" ||
    source.dirty ||
    source.head !== project.head ||
    receipt.repository !== project.repository ||
    query(["rev-parse", "--verify", `${source.base}^{commit}`]).trim() !==
      source.base ||
    query(["rev-parse", "--is-shallow-repository"]).trim() !== "false" ||
    (ignored.length > 0 && !ignoredAllowed)
  ) {
    throw new Error("Project checkout does not match admission");
  }
};
