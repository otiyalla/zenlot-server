import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CalendarController } from './calendar.controller';
import { CalendarService } from './calendar.service';
import { EconomicEventsQueryDto } from './dto/economic-events-query.dto';

describe('CalendarController', () => {
  it('asks the service for the requested window', async () => {
    const service = {
      listEvents: jest.fn().mockResolvedValue({
        from: 'a',
        to: 'b',
        events: [],
        attribution: [],
      }),
    } as unknown as CalendarService;
    const controller = new CalendarController(service);

    await controller.events({
      from: '2026-12-01T05:00:00.000Z',
      to: '2027-01-01T05:00:00.000Z',
    });

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(service.listEvents).toHaveBeenCalledWith(
      '2026-12-01T05:00:00.000Z',
      '2027-01-01T05:00:00.000Z',
    );
  });
});

describe('EconomicEventsQueryDto', () => {
  it('accepts ISO instants', async () => {
    const dto = plainToInstance(EconomicEventsQueryDto, {
      from: '2026-12-01T05:00:00.000Z',
      to: '2027-01-01T05:00:00.000Z',
    });
    expect(await validate(dto)).toHaveLength(0);
  });

  it('requires both ends and rejects text that is not a date', async () => {
    expect(
      await validate(plainToInstance(EconomicEventsQueryDto, { from: 'soon' })),
    ).not.toHaveLength(0);
  });
});
