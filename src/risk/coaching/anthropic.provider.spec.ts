import { ConfigService } from '@nestjs/config';
import { AnthropicCoachingProvider } from './anthropic.provider';

const mockCreate = jest.fn();

jest.mock('@anthropic-ai/sdk', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    messages: { create: mockCreate },
  })),
}));

const parts = { system: 'sys', user: 'usr' };

function makeProvider(): AnthropicCoachingProvider {
  const config = {
    get: (key: string) =>
      key === 'ANTHROPIC_API_KEY' ? 'test-key' : undefined,
  } as unknown as ConfigService;
  return new AnthropicCoachingProvider(config);
}

describe('AnthropicCoachingProvider', () => {
  beforeEach(() => mockCreate.mockReset());

  it('returns the trimmed text block, skipping thinking blocks', async () => {
    mockCreate.mockResolvedValue({
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: '' },
        { type: 'text', text: '  Keep risk under 1%.  ' },
      ],
    });
    await expect(makeProvider().generate(parts)).resolves.toBe(
      'Keep risk under 1%.',
    );
  });

  it('sends the default model, low effort and a cached system prompt', async () => {
    mockCreate.mockResolvedValue({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'ok' }],
    });
    await makeProvider().generate(parts);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'claude-sonnet-5-5',
        output_config: { effort: 'low' },
        system: [
          expect.objectContaining({
            text: 'sys',
            cache_control: { type: 'ephemeral' },
          }),
        ],
      }),
    );
  });

  it('throws when there is no text block so failover can run', async () => {
    mockCreate.mockResolvedValue({
      stop_reason: 'max_tokens',
      content: [{ type: 'thinking', thinking: '' }],
    });
    await expect(makeProvider().generate(parts)).rejects.toThrow(
      /no coaching text.*max_tokens/,
    );
  });

  it('throws when the text block is only whitespace', async () => {
    mockCreate.mockResolvedValue({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: '   ' }],
    });
    await expect(makeProvider().generate(parts)).rejects.toThrow(
      /no coaching text/,
    );
  });
});
