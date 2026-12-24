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

describe('Idempotency Protection (PostgreSQL-backed)', () => {
  let pool: Pool;
  let mockLlm: MockStreamingLlmProvider;
  let baseUrl: string;
  let closeServer: () => Promise<void>;

  before(async () => {
    pool = await createTestPool();
    mockLlm = new MockStreamingLlmProvider();
    const srv = await startTestServer({ pool, llmProvider: mockLlm });
    baseUrl = srv.baseUrl;
    closeServer = srv.close;
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    mockLlm.reset();
  });

  after(async () => {
    await closeServer();
    await pool.end();
  });

  it('replays conversation creation for identical Idempotency-Key and rejects mismatched payload with 422', async () => {
    const key = 'create-conv-001';
    const headers = {
      'Content-Type': 'application/json',
      'X-User-Id': 'alice',
      'Idempotency-Key': key,
    };

    const res1 = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Architecture Review', contextPolicy: 'summarize' }),
    });
    assert.equal(res1.status, 201);
    const body1 = (await res1.json()) as { conversation: { id: string } };

    // Exact retry with same key and same payload -> replayed, no duplicate row
    const res2 = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ contextPolicy: 'summarize', title: 'Architecture Review' }), // different key order, same canonical hash!
    });
    assert.equal(res2.status, 201);
    assert.equal(res2.headers.get('idempotency-replayed'), 'true');
    const body2 = (await res2.json()) as { conversation: { id: string } };
    assert.equal(body2.conversation.id, body1.conversation.id);

    // Verify only 1 conversation exists in PostgreSQL
    const listRes = await fetch(`${baseUrl}/api/conversations`, {
      headers: { 'X-User-Id': 'alice' },
    });
    const listBody = (await listRes.json()) as { conversations: unknown[] };
    assert.equal(listBody.conversations.length, 1);

    // Same key with DIFFERENT payload -> 422 IDEMPOTENCY_PAYLOAD_MISMATCH
    const res3 = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Different Title', contextPolicy: 'truncate' }),
    });
    assert.equal(res3.status, 422);
    const err3 = (await res3.json()) as { error: { code: string } };
    assert.equal(err3.error.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');
  });

  it('replays streamed message response without calling the LLM a second time or duplicating messages', async () => {
    const convRes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
      body: JSON.stringify({ title: 'Idempotent Chat' }),
    });
    const { conversation } = (await convRes.json()) as { conversation: { id: string } };

    mockLlm.configureNext({ chunks: ['Idempotent ', 'response ', 'works!'], chunkDelayMs: 5 });

    const msgKey = 'turn-key-123';
    const sendOnce = () =>
      fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-User-Id': 'alice',
          'Idempotency-Key': msgKey,
        },
        body: JSON.stringify({ content: 'Explain idempotency in one sentence.' }),
      });

    const firstRes = await sendOnce();
    assert.equal(firstRes.status, 200);
    const firstEvents = parseSseTranscript(await firstRes.text());
    assert.equal(mockLlm.streamCallCount, 1);
    assert.equal(firstEvents.find((e) => e.event === 'meta')?.data.replayed, false);

    // Second request with the SAME Idempotency-Key -> cached SSE replay, 0 new LLM calls!
    const secondRes = await sendOnce();
    assert.equal(secondRes.status, 200);
    const secondEvents = parseSseTranscript(await secondRes.text());
    assert.equal(mockLlm.streamCallCount, 1, 'LLM must NOT be called again on idempotent replay');
    assert.equal(secondEvents.find((e) => e.event === 'meta')?.data.replayed, true);
    const replayedText = secondEvents
      .filter((e) => e.event === 'delta')
      .map((e) => String(e.data.text))
      .join('');
    assert.equal(replayedText, 'Idempotent response works!');

    // Verify PostgreSQL only contains 2 messages (1 user + 1 assistant), not 4
    const historyRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}`, {
      headers: { 'X-User-Id': 'alice' },
    });
    const historyBody = (await historyRes.json()) as { messages: unknown[] };
    assert.equal(historyBody.messages.length, 2);
  });

  it('returns 409 Conflict when a duplicate request arrives while the first is still in progress', async () => {
    const convRes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
      body: JSON.stringify({ title: 'Concurrency Test' }),
    });
    const { conversation } = (await convRes.json()) as { conversation: { id: string } };

    // Make the first stream take ~200ms
    mockLlm.configureNext({ chunks: ['slow ', 'chunk ', '1', '2'], chunkDelayMs: 60 });

    const key = 'concurrent-key-99';
    const req1Promise = fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-User-Id': 'alice',
        'Idempotency-Key': key,
      },
      body: JSON.stringify({ content: 'Slow prompt' }),
    });

    // Wait briefly so req1 acquires the DB lock and begins streaming
    await new Promise((r) => setTimeout(r, 40));

    const req2Res = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-User-Id': 'alice',
        'Idempotency-Key': key,
      },
      body: JSON.stringify({ content: 'Slow prompt' }),
    });

    assert.equal(req2Res.status, 409);
    const errBody = (await req2Res.json()) as { error: { code: string } };
    assert.equal(errBody.error.code, 'IDEMPOTENCY_CONFLICT_IN_PROGRESS');

    // Allow req1 to finish cleanly
    const req1Res = await req1Promise;
    await req1Res.text();
    assert.equal(req1Res.status, 200);
  });

  it('allows safe retry with the same Idempotency-Key after an upstream LLM error', async () => {
    const convRes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
      body: JSON.stringify({ title: 'Retry After Failure' }),
    });
    const { conversation } = (await convRes.json()) as { conversation: { id: string } };

    const key = 'retry-after-fail-001';

    // First attempt fails upstream
    mockLlm.configureNext({ shouldFail: true });
    const failRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-User-Id': 'alice',
        'Idempotency-Key': key,
      },
      body: JSON.stringify({ content: 'Retry me safely' }),
    });
    const failEvents = parseSseTranscript(await failRes.text());
    assert.ok(
      failEvents.some((e) => e.event === 'error' && e.data.code === 'LLM_UPSTREAM_ERROR'),
      'Expected SSE error event on upstream failure',
    );

    // Second attempt with the SAME key reclaims the failed lock and succeeds
    mockLlm.configureNext({ chunks: ['Recovered ', 'on retry!'], chunkDelayMs: 5 });
    const retryRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-User-Id': 'alice',
        'Idempotency-Key': key,
      },
      body: JSON.stringify({ content: 'Retry me safely' }),
    });
    assert.equal(retryRes.status, 200);
    const retryEvents = parseSseTranscript(await retryRes.text());
    const text = retryEvents
      .filter((e) => e.event === 'delta')
      .map((e) => String(e.data.text))
      .join('');
    assert.equal(text, 'Recovered on retry!');
    assert.ok(retryEvents.some((e) => e.event === 'done'));

    // Verify retry did NOT create a duplicate user message row in PostgreSQL
    const historyRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}`, {
      headers: { 'X-User-Id': 'alice' },
    });
    const history = (await historyRes.json()) as {
      messages: Array<{ role: string; content: string }>;
    };
    assert.equal(history.messages.length, 2);
    assert.equal(history.messages[0].role, 'user');
    assert.equal(history.messages[1].role, 'assistant');
  });
});
