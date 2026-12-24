import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { generateText, streamText, type CoreMessage } from 'ai';
import { env } from '../config/env.js';
import { UpstreamLlmError } from '../errors/app-errors.js';
import type { SummarizerInput } from './context-policy.service.js';

export interface LlmUsage {
  promptTokens: number | null;
  completionTokens: number | null;
}

export interface StreamReplyInput {
  system: string;
  messages: CoreMessage[];
  model?: string;
  maxTokens?: number;
  abortSignal?: AbortSignal;
}

export interface StreamReplyHandle {
  model: string;
  textStream: AsyncIterable<string>;
  getUsage: () => Promise<LlmUsage>;
}

export interface LlmProvider {
  readonly defaultModel: string;
  streamReply(input: StreamReplyInput): StreamReplyHandle;
  summarize(input: SummarizerInput): Promise<string>;
}

export class GeminiLlmProvider implements LlmProvider {
  public readonly defaultModel: string;
  private readonly google: ReturnType<typeof createGoogleGenerativeAI>;

  constructor(options?: { apiKey?: string; defaultModel?: string }) {
    const apiKey = options?.apiKey ?? env.GOOGLE_GENERATIVE_AI_API_KEY;
    this.defaultModel = options?.defaultModel ?? env.DEFAULT_MODEL;
    this.google = createGoogleGenerativeAI({
      apiKey: apiKey || undefined,
    });
  }

  streamReply(input: StreamReplyInput): StreamReplyHandle {
    const modelName = input.model ?? this.defaultModel;

    try {
      const result = streamText({
        model: this.google(modelName),
        system: input.system,
        messages: input.messages,
        maxTokens: input.maxTokens ?? env.MAX_OUTPUT_TOKENS,
        abortSignal: input.abortSignal,
        maxRetries: 2,
      });

      return {
        model: modelName,
        textStream: result.textStream,
        getUsage: async () => {
          try {
            const usage = await result.usage;
            return {
              promptTokens:
                typeof usage?.promptTokens === 'number' && !Number.isNaN(usage.promptTokens)
                  ? usage.promptTokens
                  : null,
              completionTokens:
                typeof usage?.completionTokens === 'number' && !Number.isNaN(usage.completionTokens)
                  ? usage.completionTokens
                  : null,
            };
          } catch {
            return { promptTokens: null, completionTokens: null };
          }
        },
      };
    } catch (err) {
      throw new UpstreamLlmError('Failed to initialize model stream', 502, err);
    }
  }

  async summarize(input: SummarizerInput): Promise<string> {
    const formattedTurns = input.messagesToFold
      .map((m) => `${m.role.toUpperCase()}: ${m.content}`)
      .join('\n');

    const prompt = input.existingSummary
      ? `Update the existing conversation summary with the newly archived turns below.
Preserve ALL concrete facts, numbers, budgets, dates, deadlines, technology choices, compliance rules, regions, and constraints verbatim.
Keep the updated summary concise (under 220 words) using compact bullet points.

EXISTING SUMMARY:
${input.existingSummary}

NEWLY ARCHIVED TURNS:
${formattedTurns}`
      : `Summarize the conversation turns below into compact bullet points (under 220 words).
Preserve ALL concrete facts, numbers, budgets, dates, deadlines, technology choices, compliance rules, regions, and constraints verbatim.

TURNS TO SUMMARIZE:
${formattedTurns}`;

    const result = await generateText({
      model: this.google(this.defaultModel),
      system:
        'You are a lossless technical conversation summarizer. Never drop concrete constraints, numbers, dates, or technology names.',
      prompt,
      maxTokens: 350,
      abortSignal: input.abortSignal,
      maxRetries: 2,
    });

    return result.text.trim();
  }
}
