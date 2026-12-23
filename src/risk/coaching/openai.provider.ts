import OpenAI from 'openai';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CoachingProvider, CoachingPromptParts } from './coaching.interface';

const DEFAULT_MODEL = 'gpt-6-luna';
const MAX_TOKENS = 400;

/**
 * True when OpenAI rejected the request because the configured model does not
 * accept `reasoning_effort` (non-reasoning models such as gpt-4o-mini return a
 * 400 "Unrecognized request argument supplied: reasoning_effort").
 */
function isReasoningEffortRejection(error: unknown): boolean {
  const e = error as { status?: number; message?: string } | null;
  return e?.status === 400 && /reasoning_effort/.test(e.message ?? '');
}

@Injectable()
export class OpenAiCoachingProvider implements CoachingProvider {
  readonly name = 'openai';
  private readonly logger = new Logger(OpenAiCoachingProvider.name);
  private client: OpenAI | null = null;
  private readonly model: string;
  // Flipped off for the life of the instance once the model rejects the param.
  private sendReasoningEffort = true;

  constructor(private readonly config: ConfigService) {
    this.model =
      this.config.get<string>('OPENAI_COACHING_MODEL') ?? DEFAULT_MODEL;
  }

  private getClient(): OpenAI {
    if (!this.client) {
      this.client = new OpenAI({
        apiKey: this.config.get<string>('OPENAI_API_KEY'),
      });
    }
    return this.client;
  }

  async generate(parts: CoachingPromptParts): Promise<string> {
    if (this.sendReasoningEffort) {
      try {
        return await this.complete(parts, true);
      } catch (error) {
        if (!isReasoningEffortRejection(error)) throw error;
        // OPENAI_COACHING_MODEL may point at a non-reasoning model (e.g. a
        // deployment still on gpt-4o-mini). Retry once without the parameter
        // and remember, so we don't pay a failed request on every call.
        this.sendReasoningEffort = false;
        this.logger.warn(
          `Model "${this.model}" rejected reasoning_effort; retrying without it.`,
        );
      }
    }
    return this.complete(parts, false);
  }

  private async complete(
    parts: CoachingPromptParts,
    withReasoningEffort: boolean,
  ): Promise<string> {
    const response = await this.getClient().chat.completions.create({
      model: this.model,
      max_completion_tokens: MAX_TOKENS,
      // gpt-6-luna reasons by default and reasoning tokens count toward
      // max_completion_tokens, which can leave no budget for the reply. A short
      // coaching reply needs no reasoning.
      ...(withReasoningEffort ? { reasoning_effort: 'none' as const } : {}),
      messages: [
        { role: 'system', content: parts.system },
        { role: 'user', content: parts.user },
      ],
    });
    const choice = response.choices[0];
    const text = choice?.message?.content?.trim() ?? '';
    if (!text) {
      // Throw rather than return '' so the failure is logged/reported instead
      // of silently dropping coaching (e.g. the token budget was exhausted).
      throw new Error(
        `OpenAI returned no coaching text (finish_reason: ${choice?.finish_reason})`,
      );
    }
    return text;
  }
}
