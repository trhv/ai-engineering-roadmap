import { createGoogleGenerativeAI } from '@ai-sdk/google';
import {
  generateObject,
  stepCountIs,
  streamText,
  tool,
  type ModelMessage,
} from 'ai';
import { env } from '../config/env.js';
import {
  CreateDraftUpdateInputSchema,
  GetIssueDetailsInputSchema,
  IssueTriageSchema,
  SearchIssuesInputSchema,
} from '../schemas/assistant.schema.js';
import { UpstreamLlmError } from '../errors/app-errors.js';
import type { ToolExecutionResult } from './tool-executor.service.js';

export interface LlmUsage {
  promptTokens: number | null;
  completionTokens: number | null;
}

export type ChatStreamEvent =
  | { type: 'text-delta'; textDelta: string }
  | { type: 'tool-call'; toolName: string; args: Record<string, unknown> }
  | { type: 'tool-result'; toolName: string; result: ToolExecutionResult };

export interface StreamChatInput {
  system: string;
  messages: ModelMessage[];
  model?: string;
  maxTokens?: number;
  abortSignal?: AbortSignal;
  executeTool: (toolName: string, args: unknown) => Promise<ToolExecutionResult>;
}

export interface StreamChatHandle {
  model: string;
  events: AsyncIterable<ChatStreamEvent>;
  getUsage: () => Promise<LlmUsage>;
}

export interface GenerateTriageInput {
  system: string;
  prompt: string;
  model?: string;
  maxTokens?: number;
  abortSignal?: AbortSignal;
}

export interface GenerateTriageResult {
  model: string;
  rawObject: unknown;
  usage: LlmUsage;
}

export interface LlmProvider {
  readonly defaultModel: string;
  streamChat(input: StreamChatInput): StreamChatHandle;
  generateTriage(input: GenerateTriageInput): Promise<GenerateTriageResult>;
}

function normalizeTokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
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

  streamChat(input: StreamChatInput): StreamChatHandle {
    const modelName = input.model ?? this.defaultModel;

    try {
      const result = streamText({
        model: this.google(modelName),
        system: input.system,
        messages: input.messages,
        maxOutputTokens: input.maxTokens ?? env.MAX_OUTPUT_TOKENS,
        abortSignal: input.abortSignal,
        maxRetries: 2,
        stopWhen: stepCountIs(4),
        tools: {
          searchIssues: tool({
            description:
              'Read-only search over tracked engineering issues by keyword, severity (P0-P3), or status.',
            inputSchema: SearchIssuesInputSchema,
            execute: async (args) => input.executeTool('searchIssues', args),
          }),
          getIssueDetails: tool({
            description:
              'Read-only lookup of a single tracked engineering issue by exact key (e.g. ENG-101).',
            inputSchema: GetIssueDetailsInputSchema,
            execute: async (args) => input.executeTool('getIssueDetails', args),
          }),
          createDraftUpdate: tool({
            description:
              'Stage a draft engineering status update for an existing ENG-* issue. Requires human confirmation before saving.',
            inputSchema: CreateDraftUpdateInputSchema,
            execute: async (args) => input.executeTool('createDraftUpdate', args),
          }),
        },
      });

      const events: AsyncIterable<ChatStreamEvent> = {
        async *[Symbol.asyncIterator]() {
          for await (const part of result.fullStream) {
            if (part.type === 'text-delta') {
              yield { type: 'text-delta', textDelta: part.text };
            } else if (part.type === 'tool-call') {
              yield {
                type: 'tool-call',
                toolName: part.toolName,
                args: (part.input ?? {}) as Record<string, unknown>,
              };
            } else if (part.type === 'tool-result') {
              yield {
                type: 'tool-result',
                toolName: part.toolName,
                result: part.output as ToolExecutionResult,
              };
            } else if (part.type === 'error') {
              throw new UpstreamLlmError(
                'Model stream failed during generation',
                502,
                part.error,
              );
            }
          }
        },
      };

      return {
        model: modelName,
        events,
        getUsage: async () => {
          try {
            const usage = await result.totalUsage;
            return {
              promptTokens: normalizeTokenCount(usage?.inputTokens),
              completionTokens: normalizeTokenCount(usage?.outputTokens),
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

  async generateTriage(input: GenerateTriageInput): Promise<GenerateTriageResult> {
    const modelName = input.model ?? this.defaultModel;
    try {
      const result = await generateObject({
        model: this.google(modelName),
        schema: IssueTriageSchema,
        system: input.system,
        prompt: input.prompt,
        maxOutputTokens: input.maxTokens ?? env.MAX_OUTPUT_TOKENS,
        abortSignal: input.abortSignal,
        maxRetries: 2,
      });

      return {
        model: modelName,
        rawObject: result.object,
        usage: {
          promptTokens: normalizeTokenCount(result.usage?.inputTokens),
          completionTokens: normalizeTokenCount(result.usage?.outputTokens),
        },
      };
    } catch (err) {
      if (
        err instanceof Error &&
        (err.name === 'AbortError' || err.name === 'TimeoutError')
      ) {
        throw err;
      }
      throw new UpstreamLlmError('Structured triage generation failed', 502, err);
    }
  }
}
