import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '../src/config/env.js';
import type {
  ConversationSummaryRecord,
  MessageRecord,
} from '../src/db/repositories/conversation.repository.js';
import type { ContextPolicy } from '../src/schemas/chat.schema.js';
import {
  ContextPolicyService,
  estimateMessageTokens,
} from '../src/services/context-policy.service.js';
import { GeminiLlmProvider } from '../src/services/llm.service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface Scenario {
  name: string;
  description: string;
  budgetTokens: number;
  recentMessagesKeep: number;
  systemPrompt: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  probes: Array<{
    id: string;
    factLabel: string;
    question: string;
    expectedPatterns: string[];
  }>;
}

interface ProbeRunResult {
  policy: ContextPolicy;
  probeId: string;
  factLabel: string;
  passed: boolean;
  answer: string;
  promptTokens: number | null;
  completionTokens: number | null;
  estimatedPromptTokens: number;
  droppedMessages: number;
  retrievedCount: number;
  summaryUsed: boolean;
  latencyMs: number;
}

function checkRecall(answer: string, expectedPatterns: string[], probeId: string): boolean {
  const normalized = answer.toLowerCase();
  if (probeId === 'probe-1-budget') {
    // Either 42,000 or 42000 satisfies the budget check
    return expectedPatterns.some((p) => normalized.includes(p.toLowerCase()));
  }
  return expectedPatterns.every((p) => normalized.includes(p.toLowerCase()));
}

async function main(): Promise<void> {
  if (!env.GOOGLE_GENERATIVE_AI_API_KEY) {
    console.error('GOOGLE_GENERATIVE_AI_API_KEY is required in .env to run the live context policy eval.');
    process.exit(1);
  }

  const scenarioPath = path.resolve(__dirname, './long-conversation-scenario.json');
  const scenario = JSON.parse(await readFile(scenarioPath, 'utf8')) as Scenario;

  const llm = new GeminiLlmProvider({
    apiKey: env.GOOGLE_GENERATIVE_AI_API_KEY,
    defaultModel: env.DEFAULT_MODEL,
  });
  const contextService = new ContextPolicyService();

  const historyRecords: MessageRecord[] = scenario.history.map((item, idx) => ({
    id: idx + 1,
    conversationId: '00000000-0000-0000-0000-000000000099',
    role: item.role,
    content: item.content,
    status: 'completed',
    promptTokens: null,
    completionTokens: null,
    model: null,
    idempotencyKey: null,
    createdAt: new Date().toISOString(),
  }));

  const fullHistoryEstimatedTokens =
    estimateMessageTokens('system', scenario.systemPrompt) +
    historyRecords.reduce((sum, m) => sum + estimateMessageTokens(m.role, m.content), 0);

  console.log(`\nRunning Context Policy Benchmark (${scenario.name})`);
  console.log(`Model: ${llm.defaultModel}`);
  console.log(
    `Full history: ${historyRecords.length} messages (~${fullHistoryEstimatedTokens} est. tokens) vs budget: ${scenario.budgetTokens} tokens\n`,
  );

  const policies: ContextPolicy[] = ['truncate', 'summarize', 'retrieve'];
  const allResults: ProbeRunResult[] = [];
  const summaryOverheadMsByPolicy: Record<string, number> = {
    truncate: 0,
    summarize: 0,
    retrieve: 0,
  };
  let generatedRollingSummary = '';

  for (const policy of policies) {
    console.log(`=== Evaluating policy: ${policy} ===`);
    // For summarize policy, compute the rolling summary ONCE for the shared conversation state
    // (mirroring production where conversation_summaries is persisted in PostgreSQL and reused across probes).
    let sharedSummary: ConversationSummaryRecord | null = null;

    for (const probe of scenario.probes) {
      const latestMsg: MessageRecord = {
        id: historyRecords.length + 1,
        conversationId: historyRecords[0].conversationId,
        role: 'user',
        content: probe.question,
        status: 'completed',
        promptTokens: null,
        completionTokens: null,
        model: null,
        idempotencyKey: null,
        createdAt: new Date().toISOString(),
      };

      const start = Date.now();
      const buildStart = Date.now();
      const built = await contextService.buildContext({
        policy,
        systemPrompt: scenario.systemPrompt,
        history: historyRecords,
        latestUserMessage: latestMsg,
        maxContextTokens: scenario.budgetTokens,
        recentMessagesKeep: scenario.recentMessagesKeep,
        existingSummary: sharedSummary,
        summarizer: (input) => llm.summarize(input),
      });

      if (built.updatedSummary) {
        summaryOverheadMsByPolicy[policy] += Date.now() - buildStart;
        generatedRollingSummary = built.updatedSummary.summaryText;
        sharedSummary = {
          conversationId: historyRecords[0].conversationId,
          summaryText: built.updatedSummary.summaryText,
          coveredUntilMessageId: built.updatedSummary.coveredUntilMessageId,
          updatedAt: new Date().toISOString(),
        };
      }

      const handle = llm.streamReply({
        system: built.system,
        messages: built.messages,
        maxTokens: 200,
      });

      let answer = '';
      for await (const delta of handle.textStream) {
        answer += delta;
      }
      const usage = await handle.getUsage();
      const latencyMs = Date.now() - start;
      const passed = checkRecall(answer, probe.expectedPatterns, probe.id);

      allResults.push({
        policy,
        probeId: probe.id,
        factLabel: probe.factLabel,
        passed,
        answer: answer.trim().replace(/\s+/g, ' '),
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        estimatedPromptTokens: built.telemetry.estimatedPromptTokens,
        droppedMessages: built.telemetry.droppedHistoryMessages,
        retrievedCount: built.telemetry.retrievedCount,
        summaryUsed: built.telemetry.summaryUsed,
        latencyMs,
      });

      console.log(
        `  [${passed ? 'PASS' : 'FAIL'}] ${probe.factLabel} | prompt=${usage.promptTokens ?? '?'} tok | ${latencyMs}ms`,
      );
    }
  }

  // Build Markdown report with actual measured data
  const summaryRows = policies.map((policy) => {
    const rows = allResults.filter((r) => r.policy === policy);
    const passed = rows.filter((r) => r.passed).length;
    const avgPrompt = Math.round(
      rows.reduce((s, r) => s + (r.promptTokens ?? r.estimatedPromptTokens), 0) / rows.length,
    );
    const avgCompletion = Math.round(
      rows.reduce((s, r) => s + (r.completionTokens ?? 0), 0) / rows.length,
    );
    const avgLatency = Math.round(rows.reduce((s, r) => s + r.latencyMs, 0) / rows.length);
    const avgDropped = (
      rows.reduce((s, r) => s + r.droppedMessages, 0) / rows.length
    ).toFixed(1);
    return {
      policy,
      recall: `${passed}/${rows.length} (${Math.round((passed / rows.length) * 100)}%)`,
      avgPrompt,
      avgCompletion,
      avgLatency,
      avgDropped,
      summaryOverheadMs: summaryOverheadMsByPolicy[policy],
    };
  });

  const reportLines: string[] = [
    '# Context-Window Policy Evaluation Report',
    '',
    `- **Date Run:** ${new Date().toISOString()}`,
    `- **Model:** \`${llm.defaultModel}\``,
    `- **Scenario:** ${scenario.name}`,
    `- **History Size:** ${historyRecords.length} turns (~${fullHistoryEstimatedTokens} estimated tokens)`,
    `- **Configured Budget:** \`MAX_CONTEXT_TOKENS = ${scenario.budgetTokens}\`, \`RECENT_MESSAGES_KEEP = ${scenario.recentMessagesKeep}\``,
    '',
    '## Summary Comparison',
    '',
    '| Policy | Early-Fact Recall | Avg Prompt Tokens (Provider) | Avg Completion Tokens | Avg Latency | Avg Dropped Turns | One-Time Summarization Cost |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: |',
    ...summaryRows.map(
      (r) =>
        `| \`${r.policy}\` | **${r.recall}** | ${r.avgPrompt} | ${r.avgCompletion} | ${r.avgLatency} ms | ${r.avgDropped} | ${r.summaryOverheadMs > 0 ? `${r.summaryOverheadMs} ms` : '0 ms'} |`,
    ),
    '',
    '## Per-Probe Recall Breakdown',
    '',
    '| Probe / Planted Early Constraint | `truncate` | `summarize` | `retrieve` |',
    '| :--- | :---: | :---: | :---: |',
    ...scenario.probes.map((probe) => {
      const t = allResults.find((r) => r.policy === 'truncate' && r.probeId === probe.id)!;
      const s = allResults.find((r) => r.policy === 'summarize' && r.probeId === probe.id)!;
      const r = allResults.find((r) => r.policy === 'retrieve' && r.probeId === probe.id)!;
      return `| ${probe.factLabel} | ${t.passed ? 'PASS' : 'FAIL'} | ${s.passed ? 'PASS' : 'FAIL'} | ${r.passed ? 'PASS' : 'FAIL'} (ret=${r.retrievedCount}) |`;
    }),
    '',
    '## Persisted Rolling Summary Sample (`summarize` policy)',
    '',
    '```text',
    generatedRollingSummary || '(not generated)',
    '```',
    '',
    '## Sample Model Answers',
    '',
    ...allResults.map(
      (r) =>
        `- **[\`${r.policy}\` | ${r.passed ? 'PASS' : 'FAIL'}]** _${r.factLabel}_ (${r.promptTokens ?? '?'} prompt tok, ${r.latencyMs}ms): ${r.answer}`,
    ),
    '',
    '## Trade-Off Analysis',
    '',
    '1. **`truncate` (Sliding Window):** Lowest latency and zero extra LLM calls, making it cheap and predictable for short support chats. However, once early architectural constraints fall outside the token budget, recall drops completely — the assistant either admits it lost the fact or risks hallucinating.',
    '2. **`summarize` (Rolling Persisted Summary):** Preserves global constraints across long sessions at low steady-state prompt token cost because the summary is persisted in PostgreSQL (`conversation_summaries`) and updated incrementally only when new turns fall out of the recent window. Trade-off: incurs a one-time extra LLM call when turns roll out of the window, and lossy summarization can drop obscure details not emphasized in the summary prompt.',
    '3. **`retrieve` (Lexical Relevance Retrieval):** Zero extra LLM calls and preserves exact verbatim wording from earlier turns when the user query shares keywords with the historical turn. Trade-off: lexical TF-IDF matching can miss synonyms or vague follow-up questions (e.g., "what did we decide at the start?"), which is why Phase 2 (Week 5–7) upgrades lexical retrieval to dense vector embeddings + hybrid search.',
    '',
  ];

  const reportPath = path.resolve(__dirname, './context-policy-report.md');
  await writeFile(reportPath, reportLines.join('\n'), 'utf8');
  console.log(`\nReport written to ${reportPath}`);
}

main().catch((err) => {
  console.error('Eval failed:', err);
  process.exit(1);
});
