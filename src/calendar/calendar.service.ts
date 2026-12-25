import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  ECONOMIC_CALENDAR_SOURCE,
  type EconomicCalendarSource,
} from './economic-calendar.source';
import {
  EconomicEvent,
  EconomicEventsResponse,
} from './economic-event.interface';

/**
 * Longest window one request may ask for. A month view in any timezone spans
 * at most 31 days plus the offset at each end; 45 leaves room for the app to
 * pad a month grid without letting a client page through years at once.
 */
export const MAX_EVENTS_WINDOW_DAYS = 45;

const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class CalendarService {
  constructor(
    @Inject(ECONOMIC_CALENDAR_SOURCE)
    private readonly source: EconomicCalendarSource,
  ) {}

  async listEvents(
    fromIso: string,
    toIso: string,
  ): Promise<EconomicEventsResponse> {
    const from = new Date(fromIso);
    const to = new Date(toIso);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw new BadRequestException('from and to must be valid dates');
    }
    if (to.getTime() <= from.getTime()) {
      throw new BadRequestException('to must be after from');
    }
    if (to.getTime() - from.getTime() > MAX_EVENTS_WINDOW_DAYS * DAY_MS) {
      throw new BadRequestException(
        `The window can be at most ${MAX_EVENTS_WINDOW_DAYS} days`,
      );
    }

    const raw = await this.source.listEvents(from, to);
    const events = normalizeEvents(raw, from, to);
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      events,
      // Credit is only owed for sources that actually supplied events.
      attribution: events.length > 0 ? this.source.attribution() : [],
    };
  }
}

/**
 * Keeps only well-formed events inside `[from, to)`, drops repeated ids (a
 * source refreshed mid-window can repeat rows), and orders them by time, then
 * by title so ties render the same way on every device.
 */
export function normalizeEvents(
  events: EconomicEvent[],
  from: Date,
  to: Date,
): EconomicEvent[] {
  const seen = new Set<string>();
  const kept: { event: EconomicEvent; at: number }[] = [];
  for (const event of events) {
    if (!event?.id || seen.has(event.id)) continue;
    const at = new Date(event.scheduledAt).getTime();
    if (Number.isNaN(at) || at < from.getTime() || at >= to.getTime()) {
      continue;
    }
    seen.add(event.id);
    kept.push({
      event: { ...event, scheduledAt: new Date(at).toISOString() },
      at,
    });
  }
  return kept
    .sort((a, b) => a.at - b.at || a.event.title.localeCompare(b.event.title))
    .map(({ event }) => event);
}
