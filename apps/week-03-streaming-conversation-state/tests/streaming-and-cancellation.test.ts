import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Pool } from 'pg';
import {
  createTestPool,
  MockStreamingLlmProvider,
  parseSseTranscript,
  resetDatabase,
  startTestServer,
} from './helpers/test-server.js';

describe('SSE Streaming, Graceful Cancellation & Timeout Handling', () => {
  let pool: Pool;
  let mockLlm: MockStreamingLlmProvider;

  before(async () => {
    pool = await createTestPool();
    mockLlm = new MockStreamingLlmProvider();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    mockLlm.reset();
  });

  after(async () => {
    await pool.end();
  });

  it('streams meta, incremental delta chunks, and done events end-to-end', async () => {
    const srv = await startTestServer({ pool, llmProvider: mockLlm });
    try {
      const convRes = await fetch(`${srv.baseUrl}/api/conversations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
        body: JSON.stringify({ title: 'SSE Test' }),
      });
      const { conversation } = (await convRes.json()) as { conversation: { id: string } };

      mockLlm.configureNext({ chunks: ['Token1 ', 'Token2 ', 'Token3'], chunkDelayMs: 5 });

      const res = await fetch(`${srv.baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
        body: JSON.stringify({ content: 'Stream me three tokens' }),
      });

      assert.equal(res.status, 200);
      assert.ok(res.headers.get('content-type')?.includes('text/event-stream'));

      const events = parseSseTranscript(await res.text());
      assert.equal(events[0]?.event, 'meta');
      const deltas = events.filter((e) => e.event === 'delta').map((e) => String(e.data.text));
      assert.deepEqual(deltas, ['Token1 ', 'Token2 ', 'Token3']);

      const doneEvent = events.find((e) => e.event === 'done');
      assert.ok(doneEvent, 'Expected final done event');
      assert.equal(doneEvent.data.status, 'completed');
      assert.equal(doneEvent.data.replayed, false);
    } finally {
      await srv.close();
    }
  });

  it('aborts upstream LLM and persists partial output with status="cancelled" when client disconnects mid-stream', async () => {
    const srv = await startTestServer({ pool, llmProvider: mockLlm });
    try {
      const convRes = await fetch(`${srv.baseUrl}/api/conversations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
        body: JSON.stringify({ title: 'Cancellation Test' }),
      });
      const { conversation } = (await convRes.json()) as { conversation: { id: string } };

      mockLlm.configureNext({
        chunks: ['Part1 ', 'Part2 ', 'Part3 ', 'Part4 ', 'Part5 ', 'Part6 ', 'Part7 ', 'Part8'],
        chunkDelayMs: 60,
      });

      const controller = new AbortController();
      let receivedDeltas = 0;

      try {
        const res = await fetch(`${srv.baseUrl}/api/conversations/${conversation.id}/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-User-Id': 'alice',
            'Idempotency-Key': 'cancel-test-001',
          },
          body: JSON.stringify({ content: 'Generate a long reply so I can cancel it' }),
          signal: controller.signal,
        });

        const reader = res.body!.getReader();
        const decoder = new TextDecoder();

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          const matches = chunk.match(/event: delta/g);
          if (matches) {
            receivedDeltas += matches.length;
          }
          if (receivedDeltas >= 2) {
            // Simulate user clicking "Stop Generation" mid-stream
            controller.abort();
            break;
          }
        }
      } catch (err) {
        assert.equal((err as Error).name, 'AbortError');
      }

      // Give server a brief moment to finalize partial persistence after socket close
      await new Promise((r) => setTimeout(r, 150));

      assert.equal(mockLlm.abortedCount, 1, 'Expected upstream LLM stream to receive abort signal');

      const historyRes = await fetch(`${srv.baseUrl}/api/conversations/${conversation.id}`, {
        headers: { 'X-User-Id': 'alice' },
      });
      const history = (await historyRes.json()) as {
        messages: Array<{ role: string; content: string; status: string }>;
      };

      assert.equal(history.messages.length, 2);
      assert.equal(history.messages[1].role, 'assistant');
      assert.equal(history.messages[1].status, 'cancelled');
      assert.ok(
        history.messages[1].content.startsWith('Part1 Part2'),
        `Expected partial output starting with "Part1 Part2", got "${history.messages[1].content}"`,
      );
      assert.ok(
        !history.messages[1].content.includes('Part8'),
        'Stream should have stopped before reaching final chunk',
      );
    } finally {
      await srv.close();
    }
  });

  it('enforces server-side request timeout and emits LLM_TIMEOUT SSE error', async () => {
    const srv = await startTestServer({
      pool,
      llmProvider: mockLlm,
      envOverrides: { REQUEST_TIMEOUT_MS: 120 },
    });
    try {
      const convRes = await fetch(`${srv.baseUrl}/api/conversations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
        body: JSON.stringify({ title: 'Timeout Test' }),
      });
      const { conversation } = (await convRes.json()) as { conversation: { id: string } };

      mockLlm.configureNext({
        chunks: ['Slow1 ', 'Slow2 ', 'Slow3 ', 'Slow4 '],
        chunkDelayMs: 90,
      });

      const res = await fetch(`${srv.baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
        body: JSON.stringify({ content: 'Trigger timeout' }),
      });

      const events = parseSseTranscript(await res.text());
      assert.ok(
        events.some((e) => e.event === 'error' && e.data.code === 'LLM_TIMEOUT'),
        'Expected LLM_TIMEOUT SSE error event',
      );
      assert.equal(mockLlm.abortedCount, 1, 'Expected upstream LLM stream to abort on timeout');
    } finally {
      await srv.close();
    }
  });
});
