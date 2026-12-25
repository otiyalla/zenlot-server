import { Injectable } from '@nestjs/common';
import { EconomicEvent } from './economic-event.interface';
import {
  EconomicCalendarSource,
  SourceCoverage,
} from './economic-calendar.source';

/**
 * Curated high-impact official schedules for Calendar View V1 (SCRUM-13).
 *
 * Decision (Dec 25, 2026): free official release schedules kept as a curated
 * list. US releases (NFP, CPI, ...) from the BLS calendar; central bank rate
 * decisions from the meeting dates each bank publishes a year ahead.
 *
 * The BLS iCal feed blocks automated retrieval, so this source ships a static
 * list that is refreshed once a year (or when the banks publish the next
 * year's meetings). Impact tags are our own. No forecast or actual figures.
 *
 * Coverage: none. The list is a curated subset (FOMC decisions, BLS jobs and
 * CPI) and leaves out other high-impact releases such as GDP, PCE, retail
 * sales and other central banks. An empty window here therefore can't mean
 * "no high-impact news", so the source reports no coverage and clients say the
 * news rule couldn't be checked. Report a window only once the list is a
 * complete high-impact calendar for it.
 */
@Injectable()
export class OfficialSchedulesSource implements EconomicCalendarSource {
  // High-impact events only. Times are the standard release times in UTC.
  // 8:30 AM ET = 13:30 UTC (EST) / 12:30 UTC (EDT). 2:00 PM ET = 19:00 / 18:00.
  private static readonly EVENTS: EconomicEvent[] = [
    // 2027 FOMC decisions (second day of the meeting, 2:00 PM ET)
    {
      id: 'fed-fomc-2027-01-27',
      title: 'FOMC Rate Decision',
      country: 'US',
      currency: 'USD',
      impact: 'high',
      scheduledAt: '2027-01-27T19:00:00.000Z',
      allDay: false,
      source: 'fed',
    },
    {
      id: 'fed-fomc-2027-03-17',
      title: 'FOMC Rate Decision',
      country: 'US',
      currency: 'USD',
      impact: 'high',
      scheduledAt: '2027-03-17T18:00:00.000Z',
      allDay: false,
      source: 'fed',
    },
    {
      id: 'fed-fomc-2027-04-28',
      title: 'FOMC Rate Decision',
      country: 'US',
      currency: 'USD',
      impact: 'high',
      scheduledAt: '2027-04-28T18:00:00.000Z',
      allDay: false,
      source: 'fed',
    },
    {
      id: 'fed-fomc-2027-06-09',
      title: 'FOMC Rate Decision',
      country: 'US',
      currency: 'USD',
      impact: 'high',
      scheduledAt: '2027-06-09T18:00:00.000Z',
      allDay: false,
      source: 'fed',
    },
    {
      id: 'fed-fomc-2027-07-28',
      title: 'FOMC Rate Decision',
      country: 'US',
      currency: 'USD',
      impact: 'high',
      scheduledAt: '2027-07-28T18:00:00.000Z',
      allDay: false,
      source: 'fed',
    },
    {
      id: 'fed-fomc-2027-09-15',
      title: 'FOMC Rate Decision',
      country: 'US',
      currency: 'USD',
      impact: 'high',
      scheduledAt: '2027-09-15T18:00:00.000Z',
      allDay: false,
      source: 'fed',
    },
    {
      id: 'fed-fomc-2027-11-17',
      title: 'FOMC Rate Decision',
      country: 'US',
      currency: 'USD',
      impact: 'high',
      scheduledAt: '2027-11-17T19:00:00.000Z',
      allDay: false,
      source: 'fed',
    },
    // 2027 BLS high-impact releases (standard 8:30 AM ET)
    // Populated only through February; later months wait for the yearly refresh.
    {
      id: 'bls-empsit-2027-01-08',
      title: 'Employment Situation (NFP)',
      country: 'US',
      currency: 'USD',
      impact: 'high',
      scheduledAt: '2027-01-08T13:30:00.000Z',
      allDay: false,
      source: 'bls',
    },
    {
      id: 'bls-cpi-2027-01-13',
      title: 'Consumer Price Index (CPI)',
      country: 'US',
      currency: 'USD',
      impact: 'high',
      scheduledAt: '2027-01-13T13:30:00.000Z',
      allDay: false,
      source: 'bls',
    },
    {
      id: 'bls-empsit-2027-02-05',
      title: 'Employment Situation (NFP)',
      country: 'US',
      currency: 'USD',
      impact: 'high',
      scheduledAt: '2027-02-05T13:30:00.000Z',
      allDay: false,
      source: 'bls',
    },
    {
      id: 'bls-cpi-2027-02-11',
      title: 'Consumer Price Index (CPI)',
      country: 'US',
      currency: 'USD',
      impact: 'high',
      scheduledAt: '2027-02-11T13:30:00.000Z',
      allDay: false,
      source: 'bls',
    },
    // Add more months as the yearly list is refreshed. This is the starting
    // curated set for V1.
  ];

  listEvents(from: Date, to: Date): Promise<EconomicEvent[]> {
    const fromMs = from.getTime();
    const toMs = to.getTime();
    return Promise.resolve(
      OfficialSchedulesSource.EVENTS.filter((event) => {
        const at = new Date(event.scheduledAt).getTime();
        return at >= fromMs && at < toMs;
      }),
    );
  }

  attribution(): string[] {
    return [
      'Source: U.S. Bureau of Labor Statistics',
      'FOMC meeting dates from the Federal Reserve Board',
    ];
  }

  /**
   * No coverage: the curated list is not a complete high-impact calendar for
   * any window, so its events are context, never proof that no news was due.
   */
  coverage(): Promise<SourceCoverage | null> {
    return Promise.resolve(null);
  }
}
