/**
 * Sliding-window timestamp bucketing.
 *
 * A bucket is half-open: a timestamp belongs to a bucket only when
 * start <= timestamp < end. The first timestamp anchors the first bucket,
 * and an event that reaches or passes `end` starts a new bucket anchored at
 * that event.
 *
 * @param {number[]} timestamps
 * @param {number} windowMs
 * @returns {{ start: number, end: number, timestamps: number[] }[]}
 */
export function bucketTimestamps(timestamps, windowMs) {
  const sorted = [...timestamps].sort((left, right) => left - right);
  const buckets = [];
  let start = sorted[0];
  let end = start + windowMs;
  let current = [];

  for (const timestamp of sorted) {
    if (timestamp <= end) {
      current.push(timestamp);
      continue;
    }

    buckets.push({ start, end, timestamps: current });
    start = timestamp;
    end = timestamp + windowMs;
    current = [timestamp];
  }

  buckets.push({ start, end, timestamps: current });
  return buckets;
}

/**
 * Count timestamps that fall into the bucket containing `now`.
 *
 * @param {number[]} timestamps
 * @param {number} windowMs
 * @param {number} now
 * @returns {number}
 */
export function countInWindow(timestamps, windowMs, now) {
  const buckets = bucketTimestamps(timestamps, windowMs);
  const bucket = buckets.find((entry) => now >= entry.start && now < entry.end);
  return bucket ? bucket.timestamps.length : 0;
}
