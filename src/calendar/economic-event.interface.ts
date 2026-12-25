/**
 * One scheduled economic release or central bank decision shown on the
 * History calendar (SCRUM-13).
 *
 * V1 shows only the schedule: what is released, when, and how much it tends to
 * move the market. There are no forecast or actual figures, because the free
 * official schedules chosen for V1 don't publish them.
 */
export type EconomicEventImpact = 'high' | 'medium' | 'low';

export interface EconomicEvent {
  /** Stable id from the source, so a refreshed feed doesn't duplicate rows. */
  id: string;
  /** Release name in English, e.g. "Employment Situation (NFP)". */
  title: string;
  /** ISO 3166-1 alpha-2 country or region code, e.g. "US", "EU". */
  country: string;
  /** ISO 4217 currency the release moves, e.g. "USD". */
  currency: string;
  /** Our own tag from a short curated list, not a vendor rating. */
  impact: EconomicEventImpact;
  /** Release time as an ISO 8601 instant (UTC). */
  scheduledAt: string;
  /** True when the source gives a date but no time of day. */
  allDay: boolean;
  /** Short source key, e.g. "bls" or "fed". */
  source: string;
}

/**
 * How much of the requested window the source has complete data for.
 * `covered`: the whole window; `partial`: part of it (`from`/`to` say which
 * part); `unavailable`: none, so an empty `events` list proves nothing.
 */
export type EconomicCoverageStatus = 'covered' | 'partial' | 'unavailable';

export interface EconomicCoverage {
  status: EconomicCoverageStatus;
  /** The covered part of the window as ISO instants; null when unavailable. */
  from: string | null;
  to: string | null;
  /** When the source last refreshed its data; null when unknown. */
  updatedAt: string | null;
  /**
   * Until when the coverage holds, from the source's refresh cadence; null
   * when it doesn't expire. Clients must stop trusting it after this instant.
   */
  expiresAt: string | null;
}

export interface EconomicEventsResponse {
  /** Echo of the window that was searched, as ISO instants. */
  from: string;
  to: string;
  /** Events inside the window, ordered by time. */
  events: EconomicEvent[];
  /** Credit lines the app must show next to the events, one per source used. */
  attribution: string[];
  /**
   * Whether the source has complete data for the window. Clients must not
   * treat an empty `events` list as "no news" unless this is `covered` for
   * the times they care about.
   */
  coverage: EconomicCoverage;
}
