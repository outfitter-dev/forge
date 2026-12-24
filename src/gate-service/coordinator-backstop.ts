/**
 * The slow second look at a commit whose build is still running. The build's
 * own `status` event normally ends the wait; this read covers an event that
 * never arrives.
 */
export interface Backstop {
  /** When the next read is due. */
  at: number;
  /** Reads already made. */
  reads: number;
}

export const BACKSTOP_FIRST_MS = 60_000;
export const BACKSTOP_MAX_MS = 900_000;
/** About a day of reads at the longest interval. After that an event decides. */
export const BACKSTOP_READS = 100;

const waitAfter = (reads: number): number =>
  Math.min(BACKSTOP_FIRST_MS * 2 ** Math.min(reads, 10), BACKSTOP_MAX_MS);

export const firstBackstop = (now: number): Backstop => ({
  at: now + BACKSTOP_FIRST_MS,
  reads: 0,
});

/** The schedule after one more read, or none when that read is the last. */
export const nextBackstop = (
  backstop: Backstop,
  now: number
): Backstop | undefined => {
  const reads = backstop.reads + 1;
  return reads >= BACKSTOP_READS
    ? undefined
    : { at: now + waitAfter(reads), reads };
};
