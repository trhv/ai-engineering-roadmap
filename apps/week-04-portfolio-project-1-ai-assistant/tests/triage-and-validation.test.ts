import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  createTestHarness,
  VALID_SAMPLE_TRIAGE,
  type TestHarness,
} from './helpers/test-server.js';

describe('Structured Issue Triage Workflow & Input Validation', () => {
  let h: TestHarness;

  before(async () => {
    h = await createTestHarness({ timeoutMs: 250 });
  });

  after(async () => {
    await h.close();
  });

  beforeEach(async () => {
    await h.resetTables();
    h.llm.triageBehavior = {
      rawObject: VALID_SAMPLE_TRIAGE,
      promptTokens: 210,
      completionTokens: 165,
    };
  });

  it('returns Zod-validated structured triage output with prompt version & usage logging', async () => {
    const res = await fetch(`${h.baseUrl}/api/workflows/triage-issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
      body: JSON.stringify({
        issueText:
          'Stripe webhooks are timing out at 8s in billing-service causing duplicate emails.',
        promptVersion: 'v1.1.0',
      }),
    });

    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      triage: typeof VALID_SAMPLE_TRIAGE;
      metadata: {
        promptVersion: string;
        promptHash: string;
        promptTokens: number;
        completionTokens: number;
      };
    };

    assert.equal(data.triage.severity, 'P1');
    assert.equal(data.triage.actionItems.length, 2);
    assert.equal(data.metadata.promptVersion, 'v1.1.0');
    assert.equal(data.metadata.promptHash.length, 16);
    assert.equal(data.metadata.promptTokens, 210);
    assert.equal(data.metadata.completionTokens, 165);
  });

  it('rejects malformed model structured output at runtime boundary with 422', async () => {
    h.llm.triageBehavior = {
      rawObject: {
        summary: 'Too short',
        severity: 'CRITICAL_UNKNOWN', // invalid enum
        actionItems: [], // violates min(1)
      },
    };

    const res = await fetch(`${h.baseUrl}/api/workflows/triage-issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
      body: JSON.stringify({
        issueText:
          'Production database latency spiked above 2 seconds on checkout queries.',
      }),
    });

    assert.equal(res.status, 422);
    const body = (await res.json()) as { error: { code: string; details: unknown[] } };
    assert.equal(body.error.code, 'STRUCTURED_OUTPUT_INVALID');
    assert.ok(Array.isArray(body.error.details));
    assert.ok(body.error.details.length >= 1);
  });

  it('enforces HTTP boundary validation (401 auth, 400 short text, 400 bad promptVersion, 400 malformed JSON)', async () => {
    const noAuth = await fetch(`${h.baseUrl}/api/workflows/triage-issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueText: 'Valid length engineering issue description' }),
    });
    assert.equal(noAuth.status, 401);

    const shortText = await fetch(`${h.baseUrl}/api/workflows/triage-issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
      body: JSON.stringify({ issueText: 'short' }),
    });
    assert.equal(shortText.status, 400);

    const badVersion = await fetch(`${h.baseUrl}/api/workflows/triage-issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
      body: JSON.stringify({
        issueText: 'Valid length engineering issue description',
        promptVersion: 'v9.9.9',
      }),
    });
    assert.equal(badVersion.status, 400);

    const badJson = await fetch(`${h.baseUrl}/api/workflows/triage-issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
      body: '{"issueText": ',
    });
    assert.equal(badJson.status, 400);
  });

  it('returns 504 LLM_TIMEOUT when upstream model exceeds timeout budget', async () => {
    h.llm.triageBehavior = {
      rawObject: VALID_SAMPLE_TRIAGE,
      delayMs: 600, // exceeds 250ms test harness timeout
    };

    const res = await fetch(`${h.baseUrl}/api/workflows/triage-issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-User-Id': 'alice' },
      body: JSON.stringify({
        issueText: 'Slow provider simulation for engineering triage timeout test.',
      }),
    });

    assert.equal(res.status, 504);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'LLM_TIMEOUT');
  });
});
