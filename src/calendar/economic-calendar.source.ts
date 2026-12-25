import { Injectable } from '@nestjs/common';
import { EconomicEvent } from './economic-event.interface';

/** Nest injection token for the active {@link EconomicCalendarSource}. */
export const ECONOMIC_CALENDAR_SOURCE = Symbol('ECONOMIC_CALENDAR_SOURCE');

/**
 * Where the calendar's news events come from.
 *
 * The decision for V1 (SCRUM-13, Dec 25 2026) is free official schedules: the
 * BLS release calendar plus central bank meeting dates, kept as a curated
 * high-impact list. Loading those is a separate job that hasn't been built
 * yet, so the module binds {@link EmptyEconomicCalendarSource} for now. A later
 * source only has to implement this interface and be bound in
 * `CalendarModule`; the endpoint and the app stay as they are.
 */
export interface EconomicCalendarSource {
  /** Events whose `scheduledAt` falls in `[from, to)`. */
  listEvents(from: Date, to: Date): Promise<EconomicEvent[]>;
  /** Credit lines for the events this source returns, e.g. a BLS citation. */
  attribution(): string[];
  /**
   * The span the source has complete data for, and when it last refreshed;
   * null when it has none. A schedule loaded a year ahead would report that
   * year here.
   */
  coverage(): Promise<SourceCoverage | null>;
}

export interface SourceCoverage {
  from: Date;
  to: Date;
  updatedAt: Date | null;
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
