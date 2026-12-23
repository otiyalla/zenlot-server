import { Queue } from 'bullmq';
import { IngestionBudget } from './ingestion-budget';

const queue = (evalCommand: jest.Mock) =>
  ({
    qualifiedName: 'bull:test-candle-ingest',
    client: Promise.resolve({ eval: evalCommand }),
  }) as unknown as Queue;

describe('IngestionBudget', () => {
  it('uses one atomic reservation, namespaced to the queue and provider account', async () => {
    const evalCommand = jest.fn().mockResolvedValueOnce(1).mockResolvedValue(0);
    const first = new IngestionBudget(queue(evalCommand));
    const second = new IngestionBudget(queue(evalCommand));
    await expect(first.reserve('oanda-bid')).resolves.toBe(true);
    await expect(second.reserve('oanda')).resolves.toBe(false);

    expect(evalCommand).toHaveBeenCalledTimes(2);
    expect(evalCommand).toHaveBeenCalledWith(
      expect.stringContaining('ZREMRANGEBYSCORE'),
      1,
      'bull:test-candle-ingest:allowance:oanda',
      60_000,
      expect.any(Number),
      expect.any(String),
    );
    expect(evalCommand.mock.calls[0][5]).not.toBe(evalCommand.mock.calls[1][5]);
  });

  it('fails closed when the Redis command fails', async () => {
    const evalCommand = jest.fn().mockRejectedValue(new Error('Redis down'));
    await expect(
      new IngestionBudget(queue(evalCommand)).reserve('massive'),
    ).resolves.toBe(false);
  });

  it('fails closed when the reservation does not respond', async () => {
    jest.useFakeTimers();
    try {
      const evalCommand = jest.fn().mockReturnValue(new Promise(() => {}));
      const result = new IngestionBudget(queue(evalCommand)).reserve('massive');
      await jest.advanceTimersByTimeAsync(500);
      await expect(result).resolves.toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});
