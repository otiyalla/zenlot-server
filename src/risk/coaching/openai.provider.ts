import OpenAI from 'openai';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CoachingProvider, CoachingPromptParts } from './coaching.interface';

const DEFAULT_MODEL = 'gpt-6-luna';
const MAX_TOKENS = 400;

@Injectable()
export class OpenAiCoachingProvider implements CoachingProvider {
  readonly name = 'openai';
  private client: OpenAI | null = null;
  private readonly model: string;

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
    const response = await this.getClient().chat.completions.create({
      model: this.model,
      max_completion_tokens: MAX_TOKENS,
      // gpt-6-luna reasons by default and reasoning tokens count toward
      // max_completion_tokens, which can leave no budget for the reply. A short
      // coaching reply needs no reasoning. (Reasoning models only: a model
      // without reasoning support set via OPENAI_COACHING_MODEL may reject this.)
      reasoning_effort: 'none',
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
