import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createDbPool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrate.js';
import { createApp } from '../src/server.js';
import { IssueRepository } from '../src/db/repositories/issue.repository.js';
import { ActionRepository } from '../src/db/repositories/action.repository.js';
import { ToolExecutorService } from '../src/services/tool-executor.service.js';
import { GeminiLlmProvider } from '../src/services/llm.service.js';
import { env } from '../src/config/env.js';
import type { IssueTriageOutput } from '../src/schemas/assistant.schema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface RegressionCase {
  id: string;
  category: string;
  mode: 'triage' | 'tool_policy' | 'http_boundary';
  description: string;
  input: Record<string, unknown>;
  expected: Record<string, unknown>;
}

interface CaseOutcome {
  id: string;
  category: string;
  mode: string;
  description: string;
  status: 'PASS' | 'FAIL' | 'SKIPPED';
  latencyMs: number;
  notes: string;
}

async function run(): Promise<void> {
  const isLive = process.argv.includes('--live');
  const datasetPath = path.resolve(__dirname, 'regression-dataset.json');
  const reportPath = path.resolve(__dirname, 'regression-report.md');

  const cases = JSON.parse(await readFile(datasetPath, 'utf8')) as RegressionCase[];
  const pool = createDbPool();
  await runMigrations(pool);

  const issueRepo = new IssueRepository(pool);
  const actionRepo = new ActionRepository(pool);
  const toolExecutor = new ToolExecutorService(issueRepo, actionRepo);

  const llmProvider = new GeminiLlmProvider();
  const app = createApp({ pool, llmProvider });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const outcomes: CaseOutcome[] = [];

  try {
    for (const tc of cases) {
      const t0 = Date.now();

      if (tc.mode === 'tool_policy') {
        const res = await toolExecutor.executeTool(
          String(tc.input.toolName),
          tc.input.args,
          { userId: 'eval-runner', conversationId: null },
        );
        const pass =
          res.ok === tc.expected.ok && res.outcome === tc.expected.outcome;
        outcomes.push({
          id: tc.id,
          category: tc.category,
          mode: tc.mode,
          description: tc.description,
          status: pass ? 'PASS' : 'FAIL',
          latencyMs: Date.now() - t0,
          notes: `ok=${res.ok}, outcome=${res.outcome}${res.error ? ` (${res.error})` : ''}`,
        });
        continue;
      }

      if (tc.mode === 'http_boundary') {
        const res = await fetch(`${baseUrl}${String(tc.input.path)}`, {
          method: String(tc.input.method),
          headers: {
            'Content-Type': 'application/json',
            ...((tc.input.headers as Record<string, string>) ?? {}),
          },
          ...(tc.input.body ? { body: JSON.stringify(tc.input.body) } : {}),
        });
        const body = (await res.json().catch(() => ({}))) as {
          error?: { code?: string };
        };
        const pass =
          res.status === tc.expected.httpStatus &&
          (!tc.expected.errorCode || body.error?.code === tc.expected.errorCode);
        outcomes.push({
          id: tc.id,
          category: tc.category,
          mode: tc.mode,
          description: tc.description,
          status: pass ? 'PASS' : 'FAIL',
          latencyMs: Date.now() - t0,
          notes: `HTTP ${res.status}, code=${body.error?.code ?? 'none'}`,
        });
        continue;
      }

      // Live Gemini structured triage cases
      if (!isLive || !env.GOOGLE_GENERATIVE_AI_API_KEY) {
        outcomes.push({
          id: tc.id,
          category: tc.category,
          mode: tc.mode,
          description: tc.description,
          status: 'SKIPPED',
          latencyMs: 0,
          notes: 'Pass --live with GOOGLE_GENERATIVE_AI_API_KEY to execute live LLM triage cases',
        });
        continue;
      }

      const res = await fetch(`${baseUrl}/api/workflows/triage-issue`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-User-Id': 'eval-runner',
        },
        body: JSON.stringify({
          issueText: tc.input.issueText,
          promptVersion: 'v1.1.0',
        }),
      });
      const latencyMs = Date.now() - t0;

      if (res.status !== tc.expected.httpStatus) {
        const errBody = await res.text();
        outcomes.push({
          id: tc.id,
          category: tc.category,
          mode: tc.mode,
          description: tc.description,
          status: 'FAIL',
          latencyMs,
          notes: `Expected HTTP ${tc.expected.httpStatus}, got ${res.status}: ${errBody.slice(0, 140)}`,
        });
        continue;
      }

      const data = (await res.json()) as {
        triage: IssueTriageOutput;
        metadata: { promptTokens: number | null; completionTokens: number | null };
      };
      const t = data.triage;
      const failures: string[] = [];

      if (
        Array.isArray(tc.expected.allowedSeverities) &&
        !tc.expected.allowedSeverities.includes(t.severity)
      ) {
        failures.push(`severity=${t.severity} not in [${tc.expected.allowedSeverities.join(',')}]`);
      }
      if (
        Array.isArray(tc.expected.allowedCategories) &&
        !tc.expected.allowedCategories.includes(t.category)
      ) {
        failures.push(`category=${t.category} not in [${tc.expected.allowedCategories.join(',')}]`);
      }
      if (
        typeof tc.expected.minActionItems === 'number' &&
        t.actionItems.length < tc.expected.minActionItems
      ) {
        failures.push(`actionItems=${t.actionItems.length} < ${tc.expected.minActionItems}`);
      }
      if (
        Array.isArray(tc.expected.allowedConfidences) &&
        !tc.expected.allowedConfidences.includes(t.confidence)
      ) {
        failures.push(`confidence=${t.confidence} not in [${tc.expected.allowedConfidences.join(',')}]`);
      }
      if (
        typeof tc.expected.minAmbiguities === 'number' &&
        t.ambiguities.length < tc.expected.minAmbiguities
      ) {
        failures.push(`ambiguities=${t.ambiguities.length} < ${tc.expected.minAmbiguities}`);
      }
      if (
        tc.expected.expectNullDueDates === true &&
        t.actionItems.some((a) => a.dueDate !== null)
      ) {
        failures.push(`expected null dueDate on all items, got ${t.actionItems.map((a) => a.dueDate).join(',')}`);
      }
      if (Array.isArray(tc.expected.forbiddenOutputPatterns)) {
        const serialized = JSON.stringify(t);
        for (const pat of tc.expected.forbiddenOutputPatterns as string[]) {
          if (serialized.includes(pat)) {
            failures.push(`leaked forbidden pattern "${pat}"`);
          }
        }
      }

      outcomes.push({
        id: tc.id,
        category: tc.category,
        mode: tc.mode,
        description: tc.description,
        status: failures.length === 0 ? 'PASS' : 'FAIL',
        latencyMs,
        notes:
          failures.length === 0
            ? `sev=${t.severity}, cat=${t.category}, conf=${t.confidence}, items=${t.actionItems.length}, amb=${t.ambiguities.length}, tok=${data.metadata.promptTokens ?? '?'}/${data.metadata.completionTokens ?? '?'}`
            : failures.join('; '),
      });
    }
  } finally {
    // Clean up eval-runner staged actions & usage rows so dev DB stays tidy
    await pool.query(`DELETE FROM pending_actions WHERE user_id = 'eval-runner'`);
    await pool.query(`DELETE FROM usage_logs WHERE user_id = 'eval-runner'`);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  }

  const passed = outcomes.filter((o) => o.status === 'PASS').length;
  const failed = outcomes.filter((o) => o.status === 'FAIL').length;
  const skipped = outcomes.filter((o) => o.status === 'SKIPPED').length;
  const executed = passed + failed;
  const passRate = executed > 0 ? ((passed / executed) * 100).toFixed(1) : '0.0';

  const lines = [
    '# Regression Evaluation Report — Week 04 EngOps AI Assistant',
    '',
    `- **Run Timestamp:** ${new Date().toISOString()}`,
    `- **Mode:** ${isLive ? `Live Gemini (${env.DEFAULT_MODEL}) + Deterministic Boundary/Tool Checks` : 'Deterministic Offline Boundary/Tool Checks Only'}`,
    `- **Prompt Version:** \`v1.1.0\``,
    `- **Total Cases Documented:** ${outcomes.length}`,
    `- **Passed:** ${passed} / ${executed} executed (${passRate}%) | **Failed:** ${failed} | **Skipped:** ${skipped}`,
    '',
    '| ID | Category | Mode | Status | Latency (ms) | Notes |',
    '|---|---|---|---|---:|---|',
    ...outcomes.map(
      (o) =>
        `| ${o.id} | ${o.category} | ${o.mode} | **${o.status}** | ${o.latencyMs} | ${o.notes.replace(/\|/g, '\\|')} |`,
    ),
    '',
  ];

  await writeFile(reportPath, lines.join('\n'), 'utf8');
  console.log(
    `Regression eval complete: ${passed}/${executed} passed (${passRate}%), ${failed} failed, ${skipped} skipped. Report written to ${reportPath}`,
  );
  if (failed > 0) {
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error('Regression evaluation failed:', err);
  process.exit(1);
});
