import { Injectable } from '@nestjs/common';
import { EconomicEvent } from './economic-event.interface';

/** Nest injection token for the active {@link EconomicCalendarSource}. */
export const ECONOMIC_CALENDAR_SOURCE = Symbol('ECONOMIC_CALENDAR_SOURCE');

/**
 * Where the calendar's news events come from.
 *
 * The decision for V1 (SCRUM-13, Dec 25 2026) is free official schedules: the
 * BLS release calendar plus central bank meeting dates, kept as a curated
 * high-impact list. {@link OfficialSchedulesSource} implements that for now.
 * A later source (live BLS iCal loader, paid feed, etc.) only has to implement
 * this interface and be bound in `CalendarModule`; the endpoint and the app
 * stay as they are.
 */
export interface EconomicCalendarSource {
  /** Events whose `scheduledAt` falls in `[from, to)`. */
  listEvents(from: Date, to: Date): Promise<EconomicEvent[]>;
  /** Credit lines for the events this source returns, e.g. a BLS citation. */
  attribution(): string[];
  /**
   * The span the source has verified complete data for, when it last
   * refreshed, and until when that verification holds; null when it has none.
   * Report a span only where the schedule is complete for every release the
   * plan's news rule cares about, since clients read an empty list inside it
   * as "no high-impact news".
   */
  coverage(): Promise<SourceCoverage | null>;
}

export interface SourceCoverage {
  from: Date;
  to: Date;
  /** When the source last refreshed or verified its schedule. */
  updatedAt: Date | null;
  /**
   * When that verification stops holding, matching the source's own refresh
   * cadence (for example the next scheduled refresh). Past this instant the
   * endpoint reports coverage `unavailable`. Null means it never expires, so
   * only use null for data that cannot change.
   */
  expiresAt: Date | null;
}

/** Returns no events until a real schedule source is connected. */
@Injectable()
export class EmptyEconomicCalendarSource implements EconomicCalendarSource {
  listEvents(): Promise<EconomicEvent[]> {
    return Promise.resolve([]);
  }

  attribution(): string[] {
    return [];
  }

  coverage(): Promise<SourceCoverage | null> {
    return Promise.resolve(null);
  }
}
