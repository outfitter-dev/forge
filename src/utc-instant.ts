const WHOLE_SECOND_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;

/**
 * Milliseconds since the epoch for a whole-second UTC time such as
 * `2026-01-01T00:00:00Z`, or `null` for anything else. A date that does not
 * exist, such as February 30, is not silently moved to a real one.
 */
export const wholeSecondUtc = (value: string): number | null => {
  if (!WHOLE_SECOND_UTC.test(value)) {
    return null;
  }
  const time = Date.parse(value);
  return !Number.isNaN(time) &&
    new Date(time).toISOString() === `${value.slice(0, -1)}.000Z`
    ? time
    : null;
};

const UTC_INSTANT =
  /^(?<seconds>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(?<fraction>\d{1,3}))?Z$/u;

/**
 * Milliseconds since the epoch for an explicit UTC instant with optional
 * milliseconds, such as `2026-01-01T00:00:00.250Z`, or `null` for anything
 * else. A value without the `Z` designator is refused, because its meaning
 * would depend on the time zone of the host that reads it.
 */
export const utcInstant = (value: string): number | null => {
  const match = UTC_INSTANT.exec(value)?.groups;
  if (match?.seconds === undefined) {
    return null;
  }
  const time = Date.parse(value);
  return !Number.isNaN(time) &&
    new Date(time).toISOString() ===
      `${match.seconds}.${(match.fraction ?? "").padEnd(3, "0")}Z`
    ? time
    : null;
};
