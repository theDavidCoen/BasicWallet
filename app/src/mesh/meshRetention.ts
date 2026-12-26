/** Pure mesh public-message retention. Expo-free so contract tests can import it. */

export const RETENTION_MAX_ROWS = 500;
export const RETENTION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function retainPublicMessages<T extends { timestamp_ms: number }>(
  rows: T[],
  nowMs: number,
): T[] {
  const kept = rows
    .filter((r) => nowMs - r.timestamp_ms <= RETENTION_MAX_AGE_MS)
    .sort((a, b) => a.timestamp_ms - b.timestamp_ms);
  if (kept.length <= RETENTION_MAX_ROWS) return kept;
  return kept.slice(kept.length - RETENTION_MAX_ROWS);
}
