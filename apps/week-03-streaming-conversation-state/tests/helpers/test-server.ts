import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { loadEnv, type AppEnv } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createPool } from '../../src/db/pool.js';
import { createApp } from '../../src/server.js';
import type { SummarizerInput } from '../../src/services/context-policy.service.js';
import type {
  LlmProvider,
  StreamReplyHandle,
  StreamReplyInput,
} from '../../src/services/llm.service.js';

export interface MockStreamOptions {
  chunks?: string[];
  chunkDelayMs?: number;
  shouldFail?: boolean;
  failAfterChunks?: number;
}

export class MockStreamingLlmProvider implements LlmProvider {
  public readonly defaultModel = 'mock-gemini-2.5-flash';
  public streamCallCount = 0;
  public summarizeCallCount = 0;
  public abortedCount = 0;
  public lastStreamInput: StreamReplyInput | null = null;
  private nextOptions: MockStreamOptions = {};

  configureNext(opts: MockStreamOptions): void {
    this.nextOptions = opts;
  }

  reset(): void {
    this.streamCallCount = 0;
    this.summarizeCallCount = 0;
    this.abortedCount = 0;
    this.lastStreamInput = null;
    this.nextOptions = {};
  }

  streamReply(input: StreamReplyInput): StreamReplyHandle {
    this.streamCallCount += 1;
    this.lastStreamInput = input;

    const opts = { ...this.nextOptions };
    this.nextOptions = {};

    const chunks = opts.chunks ?? ['Hello ', 'from ', 'streamed ', 'mock!'];
    const delayMs = opts.chunkDelayMs ?? 10;
    const provider = this;

    async function* generate(): AsyncIterable<string> {
      if (opts.shouldFail && opts.failAfterChunks === undefined) {
        throw new Error('Simulated upstream LLM 503 failure');
      }

      let emitted = 0;
      for (const chunk of chunks) {
        if (input.abortSignal?.aborted) {
          provider.abortedCount += 1;
          return;
        }

        if (delayMs > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delayMs);
            const onAbort = () => {
              clearTimeout(timer);
              resolve();
            };
            input.abortSignal?.addEventListener('abort', onAbort, { once: true });
          });
        }

        if (input.abortSignal?.aborted) {
          provider.abortedCount += 1;
          return;
        }

        yield chunk;
        emitted += 1;

        if (opts.shouldFail && opts.failAfterChunks !== undefined && emitted >= opts.failAfterChunks) {
          throw new Error('Simulated mid-stream provider error');
        }
      }
    }

    return {
      model: this.defaultModel,
      textStream: generate(),
      getUsage: async () => ({
        promptTokens: 42,
        completionTokens: chunks.join('').length,
      }),
    };
  }

  async summarize(input: SummarizerInput): Promise<string> {
    this.summarizeCallCount += 1;
    const facts = input.messagesToFold
      .map((m) => `${m.role}: ${m.content.slice(0, 80)}`)
      .join(' | ');
    return input.existingSummary ? `${input.existingSummary} || ${facts}` : `Summary: ${facts}`;
  }
}

export interface ParsedSseEvent {
  event: string;
  data: Record<string, unknown>;
}

export function parseSseTranscript(raw: string): ParsedSseEvent[] {
  const events: ParsedSseEvent[] = [];
  for (const frame of raw.split('\n\n')) {
    const trimmed = frame.trim();
    if (!trimmed) continue;
    let eventName = 'message';
    let dataStr = '';
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      if (line.startsWith('data:')) dataStr += line.slice(5).trim();
    }
    if (dataStr) {
      events.push({ event: eventName, data: JSON.parse(dataStr) as Record<string, unknown> });
    }
  }
  return events;
}

export async function createTestPool(): Promise<Pool> {
  const env = loadEnv({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' });
  const pool = createPool(env.DATABASE_URL);
  await runMigrations(pool);
  return pool;
}

export async function resetDatabase(pool: Pool): Promise<void> {
  await pool.query(
    'TRUNCATE TABLE conversation_summaries, messages, idempotency_keys, conversations RESTART IDENTITY CASCADE',
  );
}

export async function startTestServer(params: {
  pool: Pool;
  llmProvider: LlmProvider;
  envOverrides?: Partial<AppEnv>;
}): Promise<{ server: Server; baseUrl: string; close: () => Promise<void> }> {
  const baseEnv = loadEnv({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' });
  const env: AppEnv = { ...baseEnv, ...params.envOverrides };
  const app = createApp({ pool: params.pool, llmProvider: params.llmProvider, env });

  const server = await new Promise<Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    server,
    baseUrl,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
