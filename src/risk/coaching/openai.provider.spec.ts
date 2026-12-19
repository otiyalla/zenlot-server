import { ConfigService } from '@nestjs/config';
import { OpenAiCoachingProvider } from './openai.provider';

const mockCreate = jest.fn();

jest.mock('openai', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    chat: { completions: { create: mockCreate } },
  })),
}));

const parts = { system: 'sys', user: 'usr' };

function makeProvider(model?: string): OpenAiCoachingProvider {
  const values: Record<string, string | undefined> = {
    OPENAI_API_KEY: 'test-key',
    OPENAI_COACHING_MODEL: model,
  };
  const config = {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
  return new OpenAiCoachingProvider(config);
}

function apiError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

/** The request body sent on the nth create() call. */
function sentBody(n: number): Record<string, unknown> {
  return (mockCreate.mock.calls as unknown[][])[n][0] as Record<
    string,
    unknown
  >;
}

const REASONING_REJECTED = apiError(
  400,
  '400 Unrecognized request argument supplied: reasoning_effort',
);

function reply(content: string | null, finishReason = 'stop') {
  return { choices: [{ finish_reason: finishReason, message: { content } }] };
}

describe('OpenAiCoachingProvider', () => {
  beforeEach(() => mockCreate.mockReset());

  it('returns the trimmed reply text', async () => {
    mockCreate.mockResolvedValue(reply('  Cut size to 1%.  '));
    await expect(makeProvider().generate(parts)).resolves.toBe(
      'Cut size to 1%.',
    );
  });

  it('sends the default model with reasoning disabled and a token cap', async () => {
    mockCreate.mockResolvedValue(reply('ok'));
    await makeProvider().generate(parts);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-6-luna',
        reasoning_effort: 'none',
        max_completion_tokens: 400,
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'usr' },
        ],
      }),
    );
  });

  it('throws with the finish_reason when the budget is exhausted (empty content)', async () => {
    mockCreate.mockResolvedValue(reply('', 'length'));
    await expect(makeProvider().generate(parts)).rejects.toThrow(
      /no coaching text.*length/,
    );
  });

  it('throws when content is null or there are no choices', async () => {
    mockCreate.mockResolvedValueOnce(reply(null));
    await expect(makeProvider().generate(parts)).rejects.toThrow(
      /no coaching text/,
    );
    mockCreate.mockResolvedValueOnce({ choices: [] });
    await expect(makeProvider().generate(parts)).rejects.toThrow(
      /no coaching text/,
    );
  });

  describe('models that do not support reasoning_effort', () => {
    it('retries once without reasoning_effort and returns the reply', async () => {
      mockCreate
        .mockRejectedValueOnce(REASONING_REJECTED)
        .mockResolvedValueOnce(reply('from gpt-4o-mini'));
      await expect(makeProvider('gpt-4o-mini').generate(parts)).resolves.toBe(
        'from gpt-4o-mini',
      );
      expect(mockCreate).toHaveBeenCalledTimes(2);
      expect(sentBody(0)).toHaveProperty('reasoning_effort', 'none');
      expect(sentBody(1)).not.toHaveProperty('reasoning_effort');
      expect(sentBody(1)).toHaveProperty('model', 'gpt-4o-mini');
    });

    it('remembers the rejection so later calls skip the failed request', async () => {
      mockCreate
        .mockRejectedValueOnce(REASONING_REJECTED)
        .mockResolvedValue(reply('ok'));
      const provider = makeProvider('gpt-4o-mini');
      await provider.generate(parts);
      mockCreate.mockClear();
      await provider.generate(parts);
      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(sentBody(0)).not.toHaveProperty('reasoning_effort');
    });

    it('does not retry other 400 errors', async () => {
      const other = apiError(400, '400 max_completion_tokens is too large');
      mockCreate.mockRejectedValue(other);
      await expect(makeProvider().generate(parts)).rejects.toBe(other);
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it('does not retry non-400 errors', async () => {
      const down = apiError(500, 'server error mentioning reasoning_effort');
      mockCreate.mockRejectedValue(down);
      await expect(makeProvider().generate(parts)).rejects.toBe(down);
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it('still throws on an empty reply after the retry', async () => {
      mockCreate
        .mockRejectedValueOnce(REASONING_REJECTED)
        .mockResolvedValueOnce(reply('', 'length'));
      await expect(makeProvider('gpt-4o-mini').generate(parts)).rejects.toThrow(
        /no coaching text.*length/,
      );
      expect(mockCreate).toHaveBeenCalledTimes(2);
    });
  });
});
