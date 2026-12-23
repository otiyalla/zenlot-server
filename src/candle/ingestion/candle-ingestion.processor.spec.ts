import { Queue } from 'bullmq';
import { CandleLiveService } from '../candle-live.service';
import { CandleService, RefreshResult } from '../candle.service';
import { ActiveSeries, RefreshState, Series } from './active-series';
import {
  CandleIngestionProcessor,
  MAX_NEW_WATCHED,
} from './candle-ingestion.processor';

jest.mock('@sentry/nestjs', () => ({ captureException: jest.fn() }));

const MINUTE = 60_000;
const now = Date.UTC(2026, 11, 9, 12, 30);
const s = (pair: string): Series => ({ pair, timeframe: 'H1' });

function fixture(
  active: Series[],
  watched: Series[] = [],
  states: Record<string, RefreshState> = {},
) {
  const queue = {
    setGlobalConcurrency: jest.fn().mockResolvedValue(1),
    upsertJobScheduler: jest.fn().mockResolvedValue(undefined),
    removeJobScheduler: jest.fn().mockResolvedValue(true),
  };
  const refreshSeries = jest.fn(
    (_pair: string): Promise<RefreshResult> => Promise.resolve('refreshed'),
  );
  const hasStoredBars = jest.fn((_pair: string) => Promise.resolve(true));
  const series = {
    list: jest.fn().mockResolvedValue(active),
    watched: jest.fn().mockResolvedValue([]),
    touch: jest.fn().mockResolvedValue(undefined),
    state: jest.fn((x: Series) => Promise.resolve(states[x.pair])),
    markRefreshed: jest.fn().mockResolvedValue(undefined),
  };
  const live = { watched: () => watched, publish: jest.fn() };
  const processor = new CandleIngestionProcessor(
    queue as unknown as Queue,
    { refreshSeries, hasStoredBars } as unknown as CandleService,
    series as unknown as ActiveSeries,
    live as unknown as CandleLiveService,
  );
  return { processor, queue, refreshSeries, hasStoredBars, series, live };
}

describe('CandleIngestionProcessor', () => {
  beforeEach(() => {
    process.env.CANDLE_BACKGROUND_INGESTION = 'true';
    jest.spyOn(Date, 'now').mockReturnValue(now);
  });
  afterEach(() => {
    delete process.env.CANDLE_BACKGROUND_INGESTION;
    delete process.env.CANDLE_INGEST_CALLS_PER_MINUTE;
    jest.restoreAllMocks();
  });

  it('keeps a series watched by another API replica refreshed', async () => {
    const { processor, series, refreshSeries } = fixture([]);
    series.watched.mockResolvedValueOnce([s('USDCAD')]);

    await processor.process();

    expect(refreshSeries).toHaveBeenCalledWith('USDCAD', 'H1');
    expect(series.touch).toHaveBeenCalledWith(s('USDCAD'), now);
  });

  it('refreshes watched series first, then the longest waiting', async () => {
    const { processor, refreshSeries, live } = fixture(
      [s('EURUSD'), s('GBPUSD')],
      [s('USDCAD')],
      {
        EURUSD: { at: now - 90 * MINUTE, ok: true },
        GBPUSD: { at: now - 120 * MINUTE, ok: true },
        USDCAD: { at: now - 6 * MINUTE, ok: true },
      },
    );

    await processor.process();

    expect(refreshSeries.mock.calls.map(([pair]) => pair)).toEqual([
      'USDCAD',
      'GBPUSD',
      'EURUSD',
    ]);
    expect(live.publish).toHaveBeenCalledTimes(1);
    expect(live.publish).toHaveBeenCalledWith('USDCAD', 'H1');
  });

  it('ignores subscriptions to pairs without bars, looking up a bounded number', async () => {
    const fake = Array.from({ length: MAX_NEW_WATCHED + 10 }, (_, i) =>
      s(`FAKE${i}`),
    );
    const { processor, refreshSeries, hasStoredBars, series } = fixture(
      [s('EURUSD')],
      [...fake, s('EURUSD')],
    );
    hasStoredBars.mockResolvedValue(false);

    await processor.process();

    expect(hasStoredBars).toHaveBeenCalledTimes(MAX_NEW_WATCHED);
    expect(refreshSeries.mock.calls.map(([pair]) => pair)).toEqual(['EURUSD']);
    expect(series.touch).toHaveBeenCalledTimes(1);
  });

  it('skips series that are not due', async () => {
    const { processor, refreshSeries } = fixture([s('EURUSD')], [], {
      EURUSD: { at: now - MINUTE, ok: true },
    });

    await processor.process();

    expect(refreshSeries).not.toHaveBeenCalled();
  });

  it('leaves a budget-deferred series due, but records a failed one', async () => {
    const { processor, refreshSeries, series } = fixture([
      s('EURUSD'),
      s('GBPUSD'),
    ]);
    refreshSeries
      .mockResolvedValueOnce('deferred')
      .mockResolvedValueOnce('failed');

    await processor.process();

    expect(series.markRefreshed).toHaveBeenCalledTimes(1);
    expect(series.markRefreshed).toHaveBeenCalledWith(s('GBPUSD'), false);
  });

  it('schedules a sweep every minute when enabled', async () => {
    const { processor, queue } = fixture([]);

    await processor.onModuleInit();

    expect(queue.setGlobalConcurrency).toHaveBeenCalledWith(1);
    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      'candle-sweep',
      { every: MINUTE },
      expect.objectContaining({ name: 'sweep' }),
    );
  });

  it('removes the schedule and does nothing when disabled', async () => {
    delete process.env.CANDLE_BACKGROUND_INGESTION;
    const { processor, queue, series } = fixture([s('EURUSD')]);

    await processor.onModuleInit();
    await processor.process();

    expect(queue.removeJobScheduler).toHaveBeenCalledWith('candle-sweep');
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
    expect(series.list).not.toHaveBeenCalled();
  });
});
