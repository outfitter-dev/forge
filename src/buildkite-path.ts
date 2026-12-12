import path from "node:path";

/** Host and project paths must be absolute and free of ASCII C0 controls. */
export const isBuildkitePath = (value: unknown): value is string => {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    return false;
  }
  for (const character of value) {
    if ((character.codePointAt(0) ?? 0) < 32) {
      return false;
    }
  }
  return true;
};
