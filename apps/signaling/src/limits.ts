// Per-person limits on how often something can be sent (chat messages, reactions). Each person keeps
// their own list of recent times on their member, so reconnecting does not reset it. Rate limits for
// every signaling event come with roadmap step 2.10.

/** When someone did something recently, oldest first. */
export type RecentTimes = number[];

/**
 * Allows at most `limit` events in any `windowMs`: if this one fits, records it and returns true;
 * otherwise returns false and records nothing, so refused attempts never count.
 */
export function allowEvent(times: RecentTimes, limit: number, windowMs: number, now = Date.now()): boolean {
  const recent = times.filter((t) => now - t < windowMs);
  times.splice(0, times.length, ...recent);
  if (recent.length >= limit) return false;
  times.push(now);
  return true;
}
