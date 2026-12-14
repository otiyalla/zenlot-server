import { ActiveSeries } from './ingestion/active-series';
import {
  CandleLiveService,
  CANDLE_REFRESH_MS,
  candleRoomKey,
} from './candle-live.service';
import { CandleService } from './candle.service';

describe('CandleLiveService', () => {
  let service: CandleLiveService;
  let candleService: { getLiveUpdate: jest.Mock };

  beforeEach(() => {
    jest.useFakeTimers();
    candleService = { getLiveUpdate: jest.fn().mockResolvedValue(null) };
    service = new CandleLiveService(candleService as unknown as CandleService);
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.useRealTimers();
  });

  it('builds a stable room key', () => {
    expect(candleRoomKey('EURUSD', 'H1')).toBe('EURUSD:H1');
  });

  it('opens one timer per room regardless of subscriber count', () => {
    service.subscribe('EURUSD', 'H1');
    service.subscribe('EURUSD', 'H1');
    expect(service.activeRoomCount()).toBe(1);
  });

  it('closes the room only when the last subscriber leaves', () => {
    service.subscribe('EURUSD', 'H1');
    service.subscribe('EURUSD', 'H1');
    service.unsubscribe('EURUSD', 'H1');
    expect(service.activeRoomCount()).toBe(1);
    service.unsubscribe('EURUSD', 'H1');
    expect(service.activeRoomCount()).toBe(0);
  });

  it('fires the tick handler on the refresh cadence', () => {
    const onTick = jest.fn();
    service.registerTickHandler(onTick);
    service.subscribe('EURUSD', 'H1');

    expect(onTick).not.toHaveBeenCalled();
    jest.advanceTimersByTime(CANDLE_REFRESH_MS);
    expect(onTick).toHaveBeenCalledWith('EURUSD', 'H1');
  });

  it('polls cache-only ticks and renews the shared watch in background mode', async () => {
    const wrappedEnv = jest.replaceProperty(process, 'env', {
      ...process.env,
      CANDLE_BACKGROUND_INGESTION: 'true',
    });
    try {
      const registry = {
        state: jest.fn().mockResolvedValue({ at: 0, ok: true }),
        requestSweep: jest.fn().mockResolvedValue(undefined),
        touchWatched: jest.fn().mockResolvedValue(undefined),
      };
      service = new CandleLiveService(
        candleService as unknown as CandleService,
        registry as unknown as ActiveSeries,
      );
      const onTick = jest.fn();
      service.registerTickHandler(onTick);
      service.subscribe('EURUSD', 'H1');

      await jest.advanceTimersByTimeAsync(60_000);

      expect(registry.touchWatched).toHaveBeenCalledTimes(2);
      expect(onTick).toHaveBeenCalledWith('EURUSD', 'H1');
    } finally {
      wrappedEnv.restore();
    }
  });

  it('stops ticking after the room closes', () => {
    const onTick = jest.fn();
    service.registerTickHandler(onTick);
    service.subscribe('EURUSD', 'H1');
    service.unsubscribe('EURUSD', 'H1');

    jest.advanceTimersByTime(CANDLE_REFRESH_MS * 2);
    expect(onTick).not.toHaveBeenCalled();
  });
});
