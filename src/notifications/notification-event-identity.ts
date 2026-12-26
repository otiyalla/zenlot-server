import type { DrawdownPeriod } from './notification.copy';

export function localCalendarDate(at: Date, timezone?: string | null): string {
  const format = (timeZone: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(at);
  try {
    return format(timezone || 'UTC');
  } catch {
    return format('UTC');
  }
}

/** One key per actual circuit-breaker window. Use the last reset date captured
 * in the settlement transaction (not the calendar at dispatch/retry time).
 * The fallback covers an as-yet-unreset, newly created drawdown row. */
export function drawdownWindowKey(
  period: DrawdownPeriod,
  occurredAt: Date,
  resetLocalDate: string | null,
  timezone?: string | null,
): string {
  const date = resetLocalDate ?? localCalendarDate(occurredAt, timezone);
  if (period === 'daily') return `daily:${date}`;
  if (period === 'monthly') return `monthly:${date.slice(0, 7)}`;
  const week = new Date(`${date}T00:00:00.000Z`);
  // Circuit breakers reset Monday in the user's timezone.
  week.setUTCDate(week.getUTCDate() - ((week.getUTCDay() + 6) % 7));
  return `weekly:${week.toISOString().slice(0, 10)}`;
}

export function weeklyReviewWindowKey(at: Date): string {
  const week = new Date(at);
  week.setUTCHours(0, 0, 0, 0);
  // The sweep runs Sunday 00:00 UTC, not the drawdown's local Monday.
  week.setUTCDate(week.getUTCDate() - week.getUTCDay());
  return `week:${week.toISOString().slice(0, 10)}`;
}
