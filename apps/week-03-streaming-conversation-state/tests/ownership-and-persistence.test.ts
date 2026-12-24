import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Pool } from 'pg';
import {
  createTestPool,
  MockStreamingLlmProvider,
  resetDatabase,
  startTestServer,
} from './helpers/test-server.js';

describe('Ownership Isolation & Persistence Across Server Restarts', () => {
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

  it('rejects unauthenticated requests and isolates conversations strictly by X-User-Id', async () => {
    const srv = await startTestServer({ pool, llmProvider: mockLlm });
    try {
      // Missing X-User-Id -> 401
      const noAuth = await fetch(`${srv.baseUrl}/api/conversations`);
      assert.equal(noAuth.status, 401);

      // Alice creates a private conversation
      const createRes = await fetch(`${srv.baseUrl}/api/conversations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
        body: JSON.stringify({ title: 'Alice Private Roadmap' }),
      });
      assert.equal(createRes.status, 201);
      const { conversation } = (await createRes.json()) as { conversation: { id: string } };

      // Bob lists conversations -> sees 0 (cannot see Alice's)
      const bobListRes = await fetch(`${srv.baseUrl}/api/conversations`, {
        headers: { 'X-User-Id': 'bob' },
      });
      const bobList = (await bobListRes.json()) as { conversations: unknown[] };
      assert.equal(bobList.conversations.length, 0);

      // Bob attempts GET on Alice's conversation -> 404 (anti-enumeration BOLA defense)
      const bobGet = await fetch(`${srv.baseUrl}/api/conversations/${conversation.id}`, {
        headers: { 'X-User-Id': 'bob' },
      });
      assert.equal(bobGet.status, 404);

      // Bob attempts POST /messages into Alice's conversation -> 404 and LLM is NOT invoked
      const bobPost = await fetch(
        `${srv.baseUrl}/api/conversations/${conversation.id}/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-User-Id': 'bob' },
          body: JSON.stringify({ content: 'Stealing context!' }),
        },
      );
      assert.equal(bobPost.status, 404);
      assert.equal(mockLlm.streamCallCount, 0);

      // Bob attempts DELETE on Alice's conversation -> 404 and Alice's conversation survives
      const bobDelete = await fetch(`${srv.baseUrl}/api/conversations/${conversation.id}`, {
        method: 'DELETE',
        headers: { 'X-User-Id': 'bob' },
      });
      assert.equal(bobDelete.status, 404);

      const aliceStillHasIt = await fetch(`${srv.baseUrl}/api/conversations/${conversation.id}`, {
        headers: { 'X-User-Id': 'alice' },
      });
      assert.equal(aliceStillHasIt.status, 200);
    } finally {
      await srv.close();
    }
  });

  it('persists conversation history in PostgreSQL across full server restarts', async () => {
    let conversationId: string;

    // Server lifecycle #1: create conversation and stream a turn
    const server1 = await startTestServer({ pool, llmProvider: mockLlm });
    try {
      const createRes = await fetch(`${server1.baseUrl}/api/conversations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
        body: JSON.stringify({ title: 'Survives Restart' }),
      });
      const { conversation } = (await createRes.json()) as { conversation: { id: string } };
      conversationId = conversation.id;

      mockLlm.configureNext({ chunks: ['PostgreSQL ', 'persists ', 'state.'], chunkDelayMs: 5 });
      const msgRes = await fetch(
        `${server1.baseUrl}/api/conversations/${conversationId}/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
          body: JSON.stringify({ content: 'Remember this across restarts!' }),
        },
      );
      assert.equal(msgRes.status, 200);
      await msgRes.text();
    } finally {
      // Shut down Server #1 completely
      await server1.close();
    }

    // Server lifecycle #2: fresh Express app instance against the same PostgreSQL DB
    const server2 = await startTestServer({ pool, llmProvider: mockLlm });
    try {
      const fetchRes = await fetch(`${server2.baseUrl}/api/conversations/${conversationId!}`, {
        headers: { 'X-User-Id': 'alice' },
      });
      assert.equal(fetchRes.status, 200);
      const data = (await fetchRes.json()) as {
        conversation: { title: string };
        messages: Array<{ role: string; content: string; status: string }>;
      };

      assert.equal(data.conversation.title, 'Survives Restart');
      assert.equal(data.messages.length, 2);
      assert.equal(data.messages[0].role, 'user');
      assert.equal(data.messages[0].content, 'Remember this across restarts!');
      assert.equal(data.messages[1].role, 'assistant');
      assert.equal(data.messages[1].content, 'PostgreSQL persists state.');
      assert.equal(data.messages[1].status, 'completed');
    } finally {
      await server2.close();
    }
  });
});
