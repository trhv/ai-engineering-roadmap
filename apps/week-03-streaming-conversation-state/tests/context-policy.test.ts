import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MessageRecord } from '../src/db/repositories/conversation.repository.js';
import {
  ContextPolicyService,
  estimateMessageTokens,
} from '../src/services/context-policy.service.js';

function makeMessage(id: number, role: 'user' | 'assistant', content: string): MessageRecord {
  return {
    id,
    conversationId: '00000000-0000-0000-0000-000000000001',
    role,
    content,
    status: 'completed',
    promptTokens: null,
    completionTokens: null,
    model: null,
    idempotencyKey: null,
    createdAt: new Date().toISOString(),
  };
}

describe('ContextPolicyService', () => {
  const service = new ContextPolicyService();
  const systemPrompt = 'You are a helpful engineering assistant.';

  it('uses fast path when all history fits within budget', async () => {
    const history = [
      makeMessage(1, 'user', 'Hello!'),
      makeMessage(2, 'assistant', 'Hi there! How can I help?'),
      makeMessage(3, 'user', 'What is 2+2?'),
    ];

    const built = await service.buildContext({
      policy: 'truncate',
      systemPrompt,
      history,
      latestUserMessage: history[2],
      maxContextTokens: 1000,
      recentMessagesKeep: 4,
      existingSummary: null,
    });

    assert.equal(built.messages.length, 3);
    assert.equal(built.telemetry.droppedHistoryMessages, 0);
    assert.equal(built.telemetry.summaryUsed, false);
    assert.equal(built.telemetry.retrievedCount, 0);
  });

  it('truncate policy drops oldest messages while staying within budget', async () => {
    const history: MessageRecord[] = [];
    for (let i = 1; i <= 12; i++) {
      history.push(
        makeMessage(
          i,
          i % 2 === 1 ? 'user' : 'assistant',
          `Turn ${i}: ${'engineering context payload '.repeat(12)}`,
        ),
      );
    }

    const latest = history[history.length - 1];
    const budget = 350;

    const built = await service.buildContext({
      policy: 'truncate',
      systemPrompt,
      history,
      latestUserMessage: latest,
      maxContextTokens: budget,
      recentMessagesKeep: 4,
      existingSummary: null,
    });

    assert.ok(built.telemetry.droppedHistoryMessages > 0, 'Expected older turns to be dropped');
    assert.ok(
      built.telemetry.estimatedPromptTokens <= budget,
      `Estimated tokens (${built.telemetry.estimatedPromptTokens}) exceeded budget (${budget})`,
    );
    assert.equal(built.messages[built.messages.length - 1]?.content, latest.content);
  });

  it('summarize policy folds older dropped turns incrementally and avoids redundant re-summarization', async () => {
    const history: MessageRecord[] = [
      makeMessage(1, 'user', 'Our annual budget cap is $42,000 and we must use PostgreSQL 16.'),
      makeMessage(2, 'assistant', 'Understood: $42,000/yr budget and PostgreSQL 16.'),
      makeMessage(3, 'user', 'Let us discuss CI/CD pipelines. ' + 'details '.repeat(40)),
      makeMessage(4, 'assistant', 'CI/CD notes: ' + 'steps '.repeat(40)),
      makeMessage(5, 'user', 'Let us discuss observability dashboards. ' + 'metrics '.repeat(40)),
      makeMessage(6, 'assistant', 'Observability notes: ' + 'logs '.repeat(40)),
      makeMessage(7, 'user', 'What is our annual budget cap?'),
    ];

    let summarizeCalls = 0;
    const summarizer = async ({
      existingSummary,
      messagesToFold,
    }: {
      existingSummary: string | null;
      messagesToFold: Array<{ role: 'user' | 'assistant'; content: string }>;
    }) => {
      summarizeCalls += 1;
      const joined = messagesToFold.map((m) => m.content).join(' | ');
      return existingSummary
        ? `${existingSummary}\nFolded: ${joined.slice(0, 120)}`
        : `Budget cap is $42,000/yr; DB is PostgreSQL 16. (${messagesToFold.length} turns)`;
    };

    const first = await service.buildContext({
      policy: 'summarize',
      systemPrompt,
      history,
      latestUserMessage: history[6],
      maxContextTokens: 280,
      recentMessagesKeep: 2,
      existingSummary: null,
      summarizer,
    });

    assert.equal(summarizeCalls, 1);
    assert.equal(first.telemetry.summaryUsed, true);
    assert.equal(first.telemetry.summaryUpdated, true);
    assert.ok(first.system.includes('<conversation_summary>'));
    assert.ok(first.system.includes('$42,000'));
    assert.equal(first.updatedSummary?.coveredUntilMessageId, 4);

    // Calling again with existingSummary already covering message #4 should NOT invoke summarizer again
    const second = await service.buildContext({
      policy: 'summarize',
      systemPrompt,
      history,
      latestUserMessage: history[6],
      maxContextTokens: 280,
      recentMessagesKeep: 2,
      existingSummary: {
        conversationId: history[0].conversationId,
        summaryText: first.updatedSummary!.summaryText,
        coveredUntilMessageId: first.updatedSummary!.coveredUntilMessageId,
        updatedAt: new Date().toISOString(),
      },
      summarizer,
    });

    assert.equal(summarizeCalls, 1, 'Expected existing summary to be reused without re-calling LLM');
    assert.equal(second.telemetry.summaryUsed, true);
    assert.equal(second.telemetry.summaryUpdated, false);
  });

  it('retrieve policy pulls relevant early turns matching the current query', async () => {
    const history: MessageRecord[] = [
      makeMessage(1, 'user', 'Mandatory constraint: GDPR data residency must stay in eu-central-1 Frankfurt.'),
      makeMessage(2, 'assistant', 'Locked in eu-central-1 Frankfurt for GDPR data residency.'),
      makeMessage(3, 'user', 'Unrelated frontend discussion about button colors. ' + 'css '.repeat(50)),
      makeMessage(4, 'assistant', 'Button styling recommendations. ' + 'tailwind '.repeat(50)),
      makeMessage(5, 'user', 'Unrelated testing pyramid discussion. ' + 'unit '.repeat(50)),
      makeMessage(6, 'assistant', 'Testing pyramid breakdown. ' + 'mocks '.repeat(50)),
      makeMessage(7, 'user', 'Which AWS region did we require for GDPR data residency?'),
    ];

    const built = await service.buildContext({
      policy: 'retrieve',
      systemPrompt,
      history,
      latestUserMessage: history[6],
      maxContextTokens: 320,
      recentMessagesKeep: 2,
      existingSummary: null,
    });

    assert.ok(built.telemetry.retrievedCount >= 1, 'Expected at least 1 relevant older message retrieved');
    assert.ok(
      built.telemetry.retrievedMessageIds.includes(1) || built.telemetry.retrievedMessageIds.includes(2),
      'Expected GDPR turn (#1 or #2) to be retrieved',
    );
    assert.ok(built.system.includes('<retrieved_relevant_history>'));
    assert.ok(built.system.includes('eu-central-1'));
    assert.ok(
      estimateMessageTokens('system', built.system) < 320,
      'Retrieved system context should respect budget',
    );
  });
});
