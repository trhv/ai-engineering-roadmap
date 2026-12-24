import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTestHarness, type TestHarness } from './helpers/test-server.js';
import { applyContextWindowBudget } from '../src/services/chat.service.js';
import type { MessageRecord } from '../src/db/repositories/conversation.repository.js';

interface ParsedSseEvent {
  event: string;
  data: Record<string, unknown>;
}

function parseSseText(raw: string): ParsedSseEvent[] {
  const events: ParsedSseEvent[] = [];
  let currentEvent = 'message';
  for (const line of raw.split('\n')) {
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      const jsonStr = line.slice(5).trim();
      if (jsonStr) {
        events.push({
          event: currentEvent,
          data: JSON.parse(jsonStr) as Record<string, unknown>,
        });
      }
    }
  }
  return events;
}

describe('Streaming Chat, Persistence, Ownership, Prompt Versioning & Feedback', () => {
  let h: TestHarness;

  before(async () => {
    h = await createTestHarness();
  });

  after(async () => {
    await h.close();
  });

  beforeEach(async () => {
    await h.resetTables();
    h.llm.chatBehavior = {
      chunks: ['Checked ', 'ENG-101 ', 'and staged draft.'],
      toolCalls: [
        { toolName: 'getIssueDetails', args: { issueKey: 'ENG-101' } },
        {
          toolName: 'createDraftUpdate',
          args: {
            issueKey: 'ENG-101',
            headline: 'Billing webhook timeout update',
            body: 'Investigating duplicate emails triggered by synchronous PDF generation.',
            severity: 'P1',
          },
        },
      ],
      promptTokens: 320,
      completionTokens: 48,
    };
  });

  it('streams SSE events including tool execution and human confirmation card, then persists to Postgres', async () => {
    const convRes = await fetch(`${h.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
      body: JSON.stringify({ title: 'ENG-101 Triage', promptVersion: 'v1.1.0' }),
    });
    assert.equal(convRes.status, 201);
    const { conversation } = (await convRes.json()) as { conversation: { id: string } };

    const streamRes = await fetch(
      `${h.baseUrl}/api/conversations/${conversation.id}/messages/stream`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
        body: JSON.stringify({ content: 'Inspect ENG-101 and draft an update.' }),
      },
    );
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') ?? '', /text\/event-stream/);

    const sseEvents = parseSseText(await streamRes.text());
    const names = sseEvents.map((e) => e.event);
    assert.ok(names.includes('meta'));
    assert.ok(names.includes('tool_call'));
    assert.ok(names.includes('tool_result'));
    assert.ok(names.includes('confirmation_required'));
    assert.ok(names.includes('token'));
    assert.ok(names.includes('done'));

    const doneEvt = sseEvents.find((e) => e.event === 'done')!;
    const assistantMsgId = String(doneEvt.data.messageId);
    assert.equal(doneEvt.data.promptVersion, 'v1.1.0');

    // Verify PostgreSQL persistence & ownership isolation
    const detailAlice = await fetch(`${h.baseUrl}/api/conversations/${conversation.id}`, {
      headers: { 'X-User-Id': 'alice' },
    });
    assert.equal(detailAlice.status, 200);
    const detail = (await detailAlice.json()) as {
      messages: Array<{ id: string; role: string; content: string }>;
      pendingActions: Array<{ id: string; status: string }>;
    };
    assert.equal(detail.messages.length, 2);
    assert.equal(detail.messages[1].content, 'Checked ENG-101 and staged draft.');
    assert.equal(detail.pendingActions.length, 1);
    assert.equal(detail.pendingActions[0].status, 'pending_confirmation');

    // Bob cannot read alice's conversation
    const detailBob = await fetch(`${h.baseUrl}/api/conversations/${conversation.id}`, {
      headers: { 'X-User-Id': 'bob' },
    });
    assert.equal(detailBob.status, 404);

    // Feedback recording + cross-user rejection
    const bobFeedback = await fetch(
      `${h.baseUrl}/api/messages/${assistantMsgId}/feedback`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-User-Id': 'bob' },
        body: JSON.stringify({ rating: 'not_helpful' }),
      },
    );
    assert.equal(bobFeedback.status, 403);

    const aliceFeedback = await fetch(
      `${h.baseUrl}/api/messages/${assistantMsgId}/feedback`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
        body: JSON.stringify({ rating: 'helpful', comment: 'Accurate summary' }),
      },
    );
    assert.equal(aliceFeedback.status, 200);

    // Analytics reflects usage and feedback sliced by promptVersion
    const analyticsRes = await fetch(`${h.baseUrl}/api/analytics/usage`, {
      headers: { 'X-User-Id': 'alice' },
    });
    assert.equal(analyticsRes.status, 200);
    const analytics = (await analyticsRes.json()) as {
      totals: { requests: number; totalTokens: number; helpfulCount: number; pendingActionsCount: number };
      byPromptVersion: Array<{ promptVersion: string; helpfulRate: number }>;
    };
    assert.equal(analytics.totals.requests, 1);
    assert.equal(analytics.totals.totalTokens, 368);
    assert.equal(analytics.totals.helpfulCount, 1);
    assert.equal(analytics.totals.pendingActionsCount, 1);
    assert.equal(analytics.byPromptVersion[0].promptVersion, 'v1.1.0');
    assert.equal(analytics.byPromptVersion[0].helpfulRate, 1);
  });

  it('exposes registered prompt versions with distinct SHA-256 hashes', async () => {
    const res = await fetch(`${h.baseUrl}/api/prompts`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      prompts: Array<{ name: string; version: string; hash: string }>;
    };
    const chatV10 = body.prompts.find(
      (p) => p.name === 'assistant_chat' && p.version === 'v1.0.0',
    );
    const chatV11 = body.prompts.find(
      (p) => p.name === 'assistant_chat' && p.version === 'v1.1.0',
    );
    assert.ok(chatV10 && chatV11);
    assert.notEqual(chatV10.hash, chatV11.hash);
  });

  it('handles abrupt client disconnect gracefully and persists partial output', async () => {
    h.llm.chatBehavior = {
      chunks: ['Part 1 ', 'Part 2 ', 'Part 3 ', 'Part 4 '],
      delayMs: 80,
      toolCalls: [],
    };

    const convRes = await fetch(`${h.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
      body: JSON.stringify({ title: 'Cancel Test' }),
    });
    const { conversation } = (await convRes.json()) as { conversation: { id: string } };

    const controller = new AbortController();
    const res = await fetch(
      `${h.baseUrl}/api/conversations/${conversation.id}/messages/stream`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
        body: JSON.stringify({ content: 'Stream a long answer' }),
        signal: controller.signal,
      },
    );

    const reader = res.body!.getReader();
    // Read first chunk then abort client connection
    await reader.read();
    await new Promise((r) => setTimeout(r, 110));
    controller.abort();
    await reader.cancel().catch(() => {});

    // Wait briefly for server cleanup to persist partial turn
    await new Promise((r) => setTimeout(r, 150));

    const detailRes = await fetch(`${h.baseUrl}/api/conversations/${conversation.id}`, {
      headers: { 'X-User-Id': 'alice' },
    });
    const detail = (await detailRes.json()) as {
      messages: Array<{ role: string; status: string; content: string }>;
    };
    const assistantMsgs = detail.messages.filter((m) => m.role === 'assistant');
    assert.equal(assistantMsgs.length, 1);
    assert.equal(assistantMsgs[0].status, 'partial');
    assert.ok(assistantMsgs[0].content.includes('Part 1'));
  });

  it('truncates oldest conversation turns when context budget is exceeded', () => {
    const mk = (i: number, len: number): MessageRecord => ({
      id: `m-${i}`,
      conversationId: 'c-1',
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `msg-${i}-` + 'x'.repeat(len),
      toolCalls: null,
      structuredOutput: null,
      status: 'completed',
      model: null,
      promptVersion: null,
      promptHash: null,
      promptTokens: null,
      completionTokens: null,
      latencyMs: null,
      createdAt: new Date().toISOString(),
    });

    const history = [mk(0, 400), mk(1, 400), mk(2, 400), mk(3, 120)];
    const windowed = applyContextWindowBudget(history, 160);
    assert.equal(windowed.droppedCount, 2);
    assert.equal(windowed.messages.length, 2);
    assert.ok(String(windowed.messages[1].content).startsWith('msg-3-'));
  });
});
