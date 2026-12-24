import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Pool } from 'pg';
import { createDbPool } from '../../src/db/pool.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createApp } from '../../src/server.js';
import type {
  ChatStreamEvent,
  GenerateTriageInput,
  GenerateTriageResult,
  LlmProvider,
  StreamChatHandle,
  StreamChatInput,
} from '../../src/services/llm.service.js';

export interface MockChatBehavior {
  chunks?: string[];
  delayMs?: number;
  toolCalls?: Array<{ toolName: string; args: Record<string, unknown> }>;
  throwError?: Error;
  promptTokens?: number;
  completionTokens?: number;
}

export interface MockTriageBehavior {
  rawObject?: unknown;
  delayMs?: number;
  throwError?: Error;
  promptTokens?: number;
  completionTokens?: number;
}

export const VALID_SAMPLE_TRIAGE = {
  summary:
    'Synchronous PDF generation inside the billing-service webhook handler causes 8s timeouts and duplicate invoice emails on Stripe retries.',
  severity: 'P1',
  category: 'incident',
  affectedServices: ['billing-service'],
  actionItems: [
    {
      title: 'Add unique constraint on webhook_event_id',
      ownerRole: 'Payments Engineer',
      priority: 'high',
      dueDate: '2026-12-26',
      rationale: 'Prevents duplicate invoice emails when Stripe retries timed-out webhooks.',
    },
    {
      title: 'Move invoice PDF rendering to background worker queue',
      ownerRole: 'Backend Engineer',
      priority: 'high',
      dueDate: '2026-12-26',
      rationale: 'Keeps webhook HTTP latency under 500ms during peak traffic.',
    },
  ],
  draftStatusUpdate: {
    headline: 'Investigating duplicate invoice emails in billing-service (P1)',
    impact: 'Approximately 400 customers received duplicate invoice emails since 10:15 UTC.',
    currentStatus: 'Root cause identified in synchronous PDF generation; fix in progress.',
    nextSteps: [
      'Deploy unique index on webhook_event_id',
      'Offload PDF rendering to asynchronous worker queue',
    ],
    eta: '2026-12-26',
  },
  confidence: 'high',
  ambiguities: [],
};

export class MockLlmProvider implements LlmProvider {
  public readonly defaultModel = 'mock-gemini-2.5-flash';
  public chatBehavior: MockChatBehavior = {
    chunks: ['Hello ', 'from ', 'EngOps ', 'Assistant!'],
    promptTokens: 120,
    completionTokens: 24,
  };
  public triageBehavior: MockTriageBehavior = {
    rawObject: VALID_SAMPLE_TRIAGE,
    promptTokens: 210,
    completionTokens: 165,
  };
  public lastStreamInput: StreamChatInput | null = null;
  public lastTriageInput: GenerateTriageInput | null = null;

  streamChat(input: StreamChatInput): StreamChatHandle {
    this.lastStreamInput = input;
    const behavior = { ...this.chatBehavior };

    const events: AsyncIterable<ChatStreamEvent> = {
      async *[Symbol.asyncIterator]() {
        if (behavior.throwError) {
          throw behavior.throwError;
        }

        for (const call of behavior.toolCalls ?? []) {
          if (input.abortSignal?.aborted) return;
          yield { type: 'tool-call', toolName: call.toolName, args: call.args };
          const result = await input.executeTool(call.toolName, call.args);
          yield { type: 'tool-result', toolName: call.toolName, result };
        }

        for (const chunk of behavior.chunks ?? []) {
          if (behavior.delayMs && behavior.delayMs > 0) {
            await new Promise<void>((resolve, reject) => {
              const t = setTimeout(resolve, behavior.delayMs);
              input.abortSignal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(t);
                  reject(new DOMException('Aborted', 'AbortError'));
                },
                { once: true },
              );
            });
          }
          if (input.abortSignal?.aborted) return;
          yield { type: 'text-delta', textDelta: chunk };
        }
      },
    };

    return {
      model: this.defaultModel,
      events,
      getUsage: async () => ({
        promptTokens: behavior.promptTokens ?? 100,
        completionTokens: behavior.completionTokens ?? 25,
      }),
    };
  }

  async generateTriage(input: GenerateTriageInput): Promise<GenerateTriageResult> {
    this.lastTriageInput = input;
    const behavior = { ...this.triageBehavior };

    if (behavior.delayMs && behavior.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, behavior.delayMs);
        input.abortSignal?.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
      });
    }

    if (behavior.throwError) {
      throw behavior.throwError;
    }

    return {
      model: this.defaultModel,
      rawObject: behavior.rawObject,
      usage: {
        promptTokens: behavior.promptTokens ?? 200,
        completionTokens: behavior.completionTokens ?? 150,
      },
    };
  }
}

export interface TestHarness {
  pool: Pool;
  llm: MockLlmProvider;
  server: Server;
  baseUrl: string;
  resetTables: () => Promise<void>;
  close: () => Promise<void>;
}

export async function createTestHarness(options?: {
  timeoutMs?: number;
}): Promise<TestHarness> {
  const pool = createDbPool();
  await runMigrations(pool);

  const llm = new MockLlmProvider();
  const app = createApp({ pool, llmProvider: llm, timeoutMs: options?.timeoutMs });

  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const resetTables = async () => {
    await pool.query(
      `TRUNCATE TABLE message_feedback, draft_updates, pending_actions, usage_logs, messages, conversations CASCADE`,
    );
  };

  await resetTables();

  return {
    pool,
    llm,
    server,
    baseUrl,
    resetTables,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await pool.end();
    },
  };
}
