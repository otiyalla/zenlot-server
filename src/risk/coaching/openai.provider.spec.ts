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

function makeProvider(): OpenAiCoachingProvider {
  const config = {
    get: (key: string) => (key === 'OPENAI_API_KEY' ? 'test-key' : undefined),
  } as unknown as ConfigService;
  return new OpenAiCoachingProvider(config);
}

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
});
