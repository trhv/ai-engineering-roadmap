import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { Command } from 'commander';

const DEFAULT_BASE_URL = process.env.ASSISTANT_API_URL ?? 'http://localhost:3004';
const DEFAULT_USER_ID = process.env.ASSISTANT_USER_ID ?? 'alice';

async function apiJson<T>(
  baseUrl: string,
  userId: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'X-User-Id': userId,
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as T & { error?: { code: string; message: string } };
  if (!res.ok) {
    throw new Error(
      `HTTP ${res.status} (${data.error?.code ?? 'ERROR'}): ${data.error?.message ?? res.statusText}`,
    );
  }
  return data;
}

async function streamTurnCli(
  baseUrl: string,
  userId: string,
  conversationId: string,
  content: string,
  promptVersion?: string,
): Promise<void> {
  const res = await fetch(
    `${baseUrl}/api/conversations/${conversationId}/messages/stream`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-User-Id': userId,
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        content,
        ...(promptVersion ? { promptVersion } : {}),
      }),
    },
  );

  if (!res.ok || !res.body) {
    const errText = await res.text();
    throw new Error(`Stream failed (${res.status}): ${errText}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = 'message';

  output.write('\nAssistant: ');

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        const jsonStr = line.slice(5).trim();
        if (!jsonStr) continue;
        const payload = JSON.parse(jsonStr) as Record<string, unknown>;

        if (currentEvent === 'token') {
          output.write(String(payload.delta ?? ''));
        } else if (currentEvent === 'tool_result') {
          output.write(
            `\n  [tool:${payload.toolName} (${payload.outcome})] ${payload.summary}\n`,
          );
        } else if (currentEvent === 'confirmation_required') {
          const action = payload.action as {
            id: string;
            payload: { issueKey: string; headline: string; severity: string };
          };
          output.write(
            `\n  [HUMAN CONFIRMATION REQUIRED] Action ${action.id}\n` +
              `    Issue: ${action.payload.issueKey} (${action.payload.severity})\n` +
              `    Headline: ${action.payload.headline}\n` +
              `    Run "/approve ${action.id}" or "/reject ${action.id}" to resolve.\n`,
          );
        } else if (currentEvent === 'done') {
          output.write(
            `\n  [done messageId=${payload.messageId} version=${payload.promptVersion} latency=${payload.latencyMs}ms tokens=${payload.promptTokens ?? '?'}/${payload.completionTokens ?? '?'}]\n`,
          );
        } else if (currentEvent === 'error') {
          output.write(`\n  [ERROR ${payload.code}] ${payload.message}\n`);
        }
      }
    }
  }
}

const program = new Command();
program
  .name('engops-cli')
  .description('CLI client for the Week 04 EngOps AI Assistant')
  .option('-u, --url <url>', 'API base URL', DEFAULT_BASE_URL)
  .option('--user <userId>', 'Authenticated user ID (X-User-Id)', DEFAULT_USER_ID)
  .option('--prompt-version <version>', 'Prompt version (v1.0.0 | v1.1.0)');

program
  .command('issues')
  .description('List tracked engineering issues')
  .action(async () => {
    const opts = program.opts<{ url: string; user: string }>();
    const { issues } = await apiJson<{
      issues: Array<{
        issueKey: string;
        severity: string;
        status: string;
        service: string;
        title: string;
      }>;
    }>(opts.url, opts.user, '/api/issues');
    for (const issue of issues) {
      console.log(
        `${issue.issueKey} [${issue.severity}] (${issue.status}) ${issue.service} — ${issue.title}`,
      );
    }
  });

program
  .command('triage')
  .description('Run Zod-validated structured issue triage workflow')
  .requiredOption('-i, --input <text>', 'Raw issue report or incident notes')
  .action(async (cmdOpts: { input: string }) => {
    const opts = program.opts<{ url: string; user: string; promptVersion?: string }>();
    const res = await apiJson<Record<string, unknown>>(
      opts.url,
      opts.user,
      '/api/workflows/triage-issue',
      {
        method: 'POST',
        body: JSON.stringify({
          issueText: cmdOpts.input,
          ...(opts.promptVersion ? { promptVersion: opts.promptVersion } : {}),
        }),
      },
    );
    console.log(JSON.stringify(res, null, 2));
  });

program
  .command('confirm <actionId>')
  .description('Approve or reject a staged write action')
  .requiredOption('-d, --decision <decision>', 'approve | reject')
  .option('-r, --reason <reason>', 'Decision reason')
  .action(async (actionId: string, cmdOpts: { decision: string; reason?: string }) => {
    const opts = program.opts<{ url: string; user: string }>();
    const res = await apiJson<Record<string, unknown>>(
      opts.url,
      opts.user,
      `/api/actions/${actionId}/confirm`,
      {
        method: 'POST',
        body: JSON.stringify({
          decision: cmdOpts.decision,
          ...(cmdOpts.reason ? { reason: cmdOpts.reason } : {}),
        }),
      },
    );
    console.log(JSON.stringify(res, null, 2));
  });

program
  .command('stats')
  .description('View token usage, latency, and feedback analytics by prompt version')
  .action(async () => {
    const opts = program.opts<{ url: string; user: string }>();
    const stats = await apiJson<Record<string, unknown>>(
      opts.url,
      opts.user,
      '/api/analytics/usage',
    );
    console.log(JSON.stringify(stats, null, 2));
  });

program
  .command('chat')
  .description('Start an interactive streaming chat session')
  .option('-c, --conversation <id>', 'Resume an existing conversation ID')
  .option('-t, --title <title>', 'Conversation title', 'CLI Engineering Session')
  .action(async (cmdOpts: { conversation?: string; title: string }) => {
    const opts = program.opts<{ url: string; user: string; promptVersion?: string }>();
    let conversationId = cmdOpts.conversation;

    if (!conversationId) {
      const created = await apiJson<{ conversation: { id: string } }>(
        opts.url,
        opts.user,
        '/api/conversations',
        {
          method: 'POST',
          body: JSON.stringify({
            title: cmdOpts.title,
            ...(opts.promptVersion ? { promptVersion: opts.promptVersion } : {}),
          }),
        },
      );
      conversationId = created.conversation.id;
    }

    console.log(
      `Connected to EngOps Assistant as "${opts.user}" | conversation=${conversationId}`,
    );
    console.log(
      'Commands: /approve <actionId> | /reject <actionId> | /feedback <msgId> helpful|not_helpful | /stats | /exit\n',
    );

    const rl = readline.createInterface({ input, output });
    try {
      while (true) {
        const line = (await rl.question('\nYou> ')).trim();
        if (!line) continue;
        if (line === '/exit' || line === '/quit') break;

        if (line.startsWith('/approve ') || line.startsWith('/reject ')) {
          const [cmd, actionId] = line.split(/\s+/);
          const decision = cmd === '/approve' ? 'approve' : 'reject';
          const res = await apiJson<Record<string, unknown>>(
            opts.url,
            opts.user,
            `/api/actions/${actionId}/confirm`,
            {
              method: 'POST',
              body: JSON.stringify({ decision }),
            },
          );
          console.log(JSON.stringify(res, null, 2));
          continue;
        }

        if (line.startsWith('/feedback ')) {
          const [, messageId, rating, ...rest] = line.split(/\s+/);
          const res = await apiJson<Record<string, unknown>>(
            opts.url,
            opts.user,
            `/api/messages/${messageId}/feedback`,
            {
              method: 'POST',
              body: JSON.stringify({
                rating,
                ...(rest.length > 0 ? { comment: rest.join(' ') } : {}),
              }),
            },
          );
          console.log(JSON.stringify(res, null, 2));
          continue;
        }

        if (line === '/stats') {
          const stats = await apiJson<Record<string, unknown>>(
            opts.url,
            opts.user,
            '/api/analytics/usage',
          );
          console.log(JSON.stringify(stats, null, 2));
          continue;
        }

        await streamTurnCli(
          opts.url,
          opts.user,
          conversationId,
          line,
          opts.promptVersion,
        );
      }
    } finally {
      rl.close();
    }
  });

program.parseAsync(process.argv).catch((err) => {
  console.error('CLI Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
