/* oxlint-disable eslint/no-bitwise -- POSIX permission checks */
import { createHash } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import path from "node:path";

const within = (root: string, file: string): boolean => {
  const relative = path.relative(root, file);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`))
  );
};

/** Audits root custody and hashes the immutable source/dependency inputs. */
export const protectedTreeDigest = (
  root: string,
  allowedRoots: readonly string[],
  ownerUid = 0
): string => {
  const hash = createHash("sha256");
  const allowed = allowedRoots.map((directory) => realpathSync(directory));
  const visit = (file: string): void => {
    const info = lstatSync(file);
    if (info.uid !== ownerUid) {
      throw new Error("Shadow input is outside protected ownership");
    }
    hash.update(JSON.stringify([path.relative(root, file), info.mode]));
    if (info.isSymbolicLink()) {
      if (!allowed.some((directory) => within(directory, realpathSync(file)))) {
        throw new Error(
          "Shadow input links outside protected source and dependencies"
        );
      }
      hash.update(readlinkSync(file));
      return;
    }
    if ((info.mode & 0o022) !== 0) {
      throw new Error(
        "Shadow input can be changed outside its protected owner"
      );
    }
    if (info.isDirectory()) {
      for (const name of readdirSync(file).toSorted()) {
        visit(path.join(file, name));
      }
    } else if (info.isFile()) {
      hash.update(readFileSync(file));
    } else {
      throw new Error("Unsupported protected shadow input");
    }
  };
  visit(root);
  return hash.digest("hex");
};
