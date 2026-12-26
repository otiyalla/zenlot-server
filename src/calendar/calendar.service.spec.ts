import { BadRequestException } from '@nestjs/common';
import {
  CalendarService,
  MAX_EVENTS_WINDOW_DAYS,
  coverageFor,
  normalizeEvents,
} from './calendar.service';
import {
  EconomicCalendarSource,
  EmptyEconomicCalendarSource,
  SourceCoverage,
} from './economic-calendar.source';
import { EconomicEvent } from './economic-event.interface';

function event(overrides: Partial<EconomicEvent> = {}): EconomicEvent {
  return {
    id: 'bls-empsit-2026-12-04',
    title: 'Employment Situation (NFP)',
    country: 'US',
    currency: 'USD',
    impact: 'high',
    scheduledAt: '2026-12-04T13:30:00.000Z',
    allDay: false,
    source: 'bls',
    ...overrides,
  };
}

function sourceWith(
  events: EconomicEvent[],
  attribution = ['Source: U.S. Bureau of Labor Statistics'],
  covered: SourceCoverage | null = {
    from: new Date('2026-01-01T00:00:00Z'),
    to: new Date('2028-01-01T00:00:00Z'),
    updatedAt: new Date('2026-12-20T00:00:00Z'),
    expiresAt: null,
  },
): EconomicCalendarSource & { listEvents: jest.Mock } {
  return {
    listEvents: jest.fn().mockResolvedValue(events),
    attribution: () => attribution,
    coverage: () => Promise.resolve(covered),
  };
}

const FROM = '2026-12-01T05:00:00.000Z';
const TO = '2027-01-01T05:00:00.000Z';

describe('CalendarService', () => {
  it('returns no events and no credit from the default empty source', async () => {
    const service = new CalendarService(new EmptyEconomicCalendarSource());

    await expect(service.listEvents(FROM, TO)).resolves.toEqual({
      from: FROM,
      to: TO,
      events: [],
      attribution: [],
      coverage: {
        status: 'unavailable',
        from: null,
        to: null,
        updatedAt: null,
        expiresAt: null,
      },
    });
  });

  it('reports covered when the source spans the window, even with no events', async () => {
    const service = new CalendarService(sourceWith([]));
    const result = await service.listEvents(FROM, TO);
    expect(result.events).toEqual([]);
    expect(result.coverage).toEqual({
      status: 'covered',
      from: FROM,
      to: TO,
      updatedAt: '2026-12-20T00:00:00.000Z',
      expiresAt: null,
    });
  });

  it('passes the window to the source and returns its events with credit', async () => {
    const source = sourceWith([event()]);
    const service = new CalendarService(source);

    const result = await service.listEvents(FROM, TO);

    expect(source.listEvents).toHaveBeenCalledWith(
      new Date(FROM),
      new Date(TO),
    );
    expect(result.events).toEqual([event()]);
    expect(result.attribution).toEqual([
      'Source: U.S. Bureau of Labor Statistics',
    ]);
  });

  it('rejects a window that ends before it starts', async () => {
    const service = new CalendarService(sourceWith([]));
    await expect(service.listEvents(TO, FROM)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.listEvents(FROM, FROM)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it(`rejects a window longer than ${MAX_EVENTS_WINDOW_DAYS} days`, async () => {
    const service = new CalendarService(sourceWith([]));
    await expect(
      service.listEvents(
        '2026-01-01T00:00:00.000Z',
        '2026-03-01T00:00:00.000Z',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects dates that do not parse', async () => {
    const service = new CalendarService(sourceWith([]));
    await expect(service.listEvents('nope', TO)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('normalizeEvents', () => {
  const from = new Date(FROM);
  const to = new Date(TO);

  it('keeps the start of the window and drops its end', () => {
    const atStart = event({ id: 'a', scheduledAt: FROM });
    const atEnd = event({ id: 'b', scheduledAt: TO });
    expect(normalizeEvents([atStart, atEnd], from, to)).toEqual([atStart]);
  });

  it('drops repeated ids, bad dates and rows without an id', () => {
    const result = normalizeEvents(
      [
        event({ id: 'a' }),
        event({ id: 'a', title: 'Duplicate' }),
        event({ id: 'c', scheduledAt: 'not a date' }),
        event({ id: '' }),
      ],
      from,
      to,
    );
    expect(result.map((e) => e.id)).toEqual(['a']);
  });

  it('orders by time, then title, and writes times as UTC ISO strings', () => {
    const result = normalizeEvents(
      [
        event({
          id: 'late',
          scheduledAt: '2026-12-10T19:00:00Z',
          title: 'FOMC',
        }),
        event({ id: 'b', scheduledAt: '2026-12-10T13:30:00Z', title: 'PPI' }),
        event({
          id: 'a',
          scheduledAt: '2026-12-10T08:30:00-05:00',
          title: 'CPI',
        }),
      ],
      from,
      to,
    );
    expect(result.map((e) => e.id)).toEqual(['a', 'b', 'late']);
    expect(result[0].scheduledAt).toBe('2026-12-10T13:30:00.000Z');
  });
});

describe('coverageFor', () => {
  const from = new Date(FROM);
  const to = new Date(TO);

  it('clips a span that ends inside the window and calls it partial', () => {
    expect(
      coverageFor(
        {
          from: new Date('2026-01-01T00:00:00Z'),
          to: new Date('2026-12-15T00:00:00Z'),
          updatedAt: null,
          expiresAt: null,
        },
        from,
        to,
      ),
    ).toEqual({
      status: 'partial',
      from: FROM,
      to: '2026-12-15T00:00:00.000Z',
      updatedAt: null,
      expiresAt: null,
    });
  });

  it('is unavailable when the span misses the window', () => {
    expect(
      coverageFor(
        {
          from: new Date('2027-02-01T00:00:00Z'),
          to: new Date('2027-03-01T00:00:00Z'),
          updatedAt: null,
          expiresAt: null,
        },
        from,
        to,
      ).status,
    ).toBe('unavailable');
  });

  it('is unavailable once the source verification has expired', () => {
    const source: SourceCoverage = {
      from: new Date('2026-01-01T00:00:00Z'),
      to: new Date('2028-01-01T00:00:00Z'),
      updatedAt: new Date('2026-12-01T00:00:00Z'),
      expiresAt: new Date('2026-12-20T00:00:00Z'),
    };
    expect(
      coverageFor(source, from, to, new Date('2026-12-19T23:59:59Z')).status,
    ).toBe('covered');
    expect(
      coverageFor(source, from, to, new Date('2026-12-20T00:00:00Z')),
    ).toEqual({
      status: 'unavailable',
      from: null,
      to: null,
      updatedAt: '2026-12-01T00:00:00.000Z',
      expiresAt: '2026-12-20T00:00:00.000Z',
    });
  });

  it('passes the expiry through so clients know when to stop trusting it', () => {
    const result = coverageFor(
      {
        from: new Date('2026-01-01T00:00:00Z'),
        to: new Date('2028-01-01T00:00:00Z'),
        updatedAt: null,
        expiresAt: new Date('2027-06-01T00:00:00Z'),
      },
      from,
      to,
      new Date('2026-12-25T00:00:00Z'),
    );
    expect(result.expiresAt).toBe('2027-06-01T00:00:00.000Z');
  });
});
