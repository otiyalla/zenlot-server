import { CalendarService } from './calendar.service';
import { OfficialSchedulesSource } from './official-schedules.source';

describe('OfficialSchedulesSource', () => {
  const source = new OfficialSchedulesSource();

  it('lists curated releases inside the window, end exclusive', async () => {
    const events = await source.listEvents(
      new Date('2027-01-01T00:00:00.000Z'),
      new Date('2027-01-13T13:30:00.000Z'),
    );
    expect(events.map((e) => e.id)).toEqual(['bls-empsit-2027-01-08']);
  });

  it('claims no coverage, because the list is not a complete high-impact calendar', async () => {
    await expect(source.coverage()).resolves.toBeNull();
  });

  it('makes the events endpoint report coverage unavailable even where it has events', async () => {
    const service = new CalendarService(source);
    const response = await service.listEvents(
      '2027-01-01T00:00:00.000Z',
      '2027-02-01T00:00:00.000Z',
    );
    expect(response.events.length).toBeGreaterThan(0);
    expect(response.coverage.status).toBe('unavailable');
    expect(response.attribution.length).toBeGreaterThan(0);
  });

  it('never reads an omitted release as "no news"', async () => {
    // JOLTS and non-US central bank decisions aren't in the curated list, so a
    // window holding only those comes back empty and must stay unverified.
    const service = new CalendarService(source);
    const response = await service.listEvents(
      '2027-02-02T00:00:00.000Z',
      '2027-02-03T00:00:00.000Z',
    );
    expect(response.events).toEqual([]);
    expect(response.coverage).toEqual({
      status: 'unavailable',
      from: null,
      to: null,
      updatedAt: null,
      expiresAt: null,
    });
  });
});
