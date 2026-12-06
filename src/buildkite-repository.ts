/**
 * Whether a Buildkite repository URL names exactly this GitHub repository,
 * in any of the three forms Buildkite reports: HTTPS, SSH, or Git protocol,
 * with or without `.git`.
 */
export const buildkiteRepositoryMatches = (
  value: unknown,
  repository: string
): boolean =>
  typeof value === "string" &&
  [
    `https://github.com/${repository}`,
    `git@github.com:${repository}`,
    `git://github.com/${repository}`,
  ].some((url) => value === url || value === `${url}.git`);
