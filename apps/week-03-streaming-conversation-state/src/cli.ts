import readline from 'node:readline';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

const program = new Command();

program
  .name('week03-cli')
  .description('Week 03 Streaming Chat & Conversation State CLI')
  .version('1.0.0');

async function consumeSseStream(
  response: globalThis.Response,
  onDelta: (text: string) => void,
  onMeta?: (meta: Record<string, unknown>) => void,
  onDone?: (done: Record<string, unknown>) => void,
): Promise<void> {
  if (!response.body) {
    throw new Error('Empty response body');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';

    for (const frame of frames) {
      let eventName = 'message';
      let dataLine = '';
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        if (line.startsWith('data:')) dataLine += line.slice(5).trim();
      }
      if (!dataLine) continue;
      const payload = JSON.parse(dataLine) as Record<string, unknown>;

      if (eventName === 'meta') {
        onMeta?.(payload);
      } else if (eventName === 'delta' && typeof payload.text === 'string') {
        onDelta(payload.text);
      } else if (eventName === 'done') {
        onDone?.(payload);
      } else if (eventName === 'error') {
        process.stdout.write(`\n[stream error] ${String(payload.message ?? 'unknown error')}\n`);
      }
    }
  }
}

program
  .command('list')
  .description('List conversations owned by the specified user')
  .option('-u, --user <userId>', 'User ID (X-User-Id)', 'alice')
  .option('-s, --server <url>', 'Server base URL', 'http://localhost:3003')
  .action(async (opts: { user: string; server: string }) => {
    const res = await fetch(`${opts.server}/api/conversations`, {
      headers: { 'X-User-Id': opts.user },
    });
    const data = (await res.json()) as {
      conversations?: Array<{
        id: string;
        title: string;
        contextPolicy: string;
        messageCount?: number;
        updatedAt: string;
      }>;
      error?: { message: string };
    };
    if (!res.ok) {
      console.error(`Error (${res.status}): ${data.error?.message ?? 'Unknown error'}`);
      process.exit(1);
    }
    console.table(
      (data.conversations ?? []).map((c) => ({
        id: c.id,
        title: c.title,
        policy: c.contextPolicy,
        messages: c.messageCount ?? 0,
        updatedAt: c.updatedAt,
      })),
    );
  });

program
  .command('history <conversationId>')
  .description('Inspect persisted messages and summary for a conversation')
  .option('-u, --user <userId>', 'User ID (X-User-Id)', 'alice')
  .option('-s, --server <url>', 'Server base URL', 'http://localhost:3003')
  .action(async (conversationId: string, opts: { user: string; server: string }) => {
    const res = await fetch(`${opts.server}/api/conversations/${conversationId}`, {
      headers: { 'X-User-Id': opts.user },
    });
    const data = (await res.json()) as {
      conversation?: { title: string; contextPolicy: string };
      summary?: { summaryText: string; coveredUntilMessageId: number } | null;
      messages?: Array<{ id: number; role: string; status: string; content: string }>;
      error?: { message: string };
    };
    if (!res.ok) {
      console.error(`Error (${res.status}): ${data.error?.message ?? 'Unknown error'}`);
      process.exit(1);
    }

    console.log(
      `\nConversation: ${data.conversation?.title} (policy: ${data.conversation?.contextPolicy})`,
    );
    if (data.summary) {
      console.log(
        `\n[Rolling Summary up to msg #${data.summary.coveredUntilMessageId}]\n${data.summary.summaryText}\n`,
      );
    }
    for (const m of data.messages ?? []) {
      console.log(`\n[#${m.id} ${m.role.toUpperCase()} | ${m.status}]\n${m.content}`);
    }
  });

program
  .command('chat')
  .description('Start an interactive streaming chat session (Ctrl+C cancels active stream)')
  .option('-u, --user <userId>', 'User ID (X-User-Id)', 'alice')
  .option('-c, --conversation <id>', 'Existing conversation UUID (creates a new one if omitted)')
  .option('-p, --policy <policy>', 'Context policy (truncate|summarize|retrieve)', 'truncate')
  .option('-b, --budget <tokens>', 'Max context token budget', '2000')
  .option('-s, --server <url>', 'Server base URL', 'http://localhost:3003')
  .action(
    async (opts: {
      user: string;
      conversation?: string;
      policy: string;
      budget: string;
      server: string;
    }) => {
      let conversationId = opts.conversation;
      const budget = Number(opts.budget) || 2000;

      if (!conversationId) {
        const createRes = await fetch(`${opts.server}/api/conversations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-User-Id': opts.user,
            'Idempotency-Key': `cli-create-${uuidv4()}`,
          },
          body: JSON.stringify({
            title: `CLI Chat (${new Date().toISOString()})`,
            contextPolicy: opts.policy,
          }),
        });
        const created = (await createRes.json()) as {
          conversation?: { id: string };
          error?: { message: string };
        };
        if (!createRes.ok || !created.conversation) {
          console.error(`Failed to create conversation: ${created.error?.message}`);
          process.exit(1);
        }
        conversationId = created.conversation.id;
      }

      console.log(
        `\nConnected as "${opts.user}" | conversation: ${conversationId} | policy: ${opts.policy} | budget: ${budget} tok`,
      );
      console.log('Type your message and press Enter. Press Ctrl+C mid-stream to cancel generation, or type "/exit" to quit.\n');

      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      let activeAbort: AbortController | null = null;

      rl.on('SIGINT', () => {
        if (activeAbort) {
          activeAbort.abort();
          activeAbort = null;
          process.stdout.write('\n[cancelled active stream — partial response saved]\n');
        } else {
          console.log('\nGoodbye.');
          rl.close();
          process.exit(0);
        }
      });

      const ask = () => {
        rl.question(`${opts.user}> `, async (line) => {
          const input = line.trim();
          if (!input) {
            ask();
            return;
          }
          if (input === '/exit' || input === '/quit') {
            rl.close();
            process.exit(0);
          }

          activeAbort = new AbortController();
          const idemKey = `cli-msg-${uuidv4()}`;

          try {
            const res = await fetch(`${opts.server}/api/conversations/${conversationId}/messages`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-User-Id': opts.user,
                'Idempotency-Key': idemKey,
              },
              body: JSON.stringify({
                content: input,
                contextPolicy: opts.policy,
                maxContextTokens: budget,
              }),
              signal: activeAbort.signal,
            });

            if (!res.ok) {
              const errBody = (await res.json().catch(() => ({}))) as {
                error?: { message?: string };
              };
              console.error(`Error (${res.status}): ${errBody.error?.message ?? 'Request failed'}`);
            } else {
              process.stdout.write('assistant> ');
              await consumeSseStream(
                res,
                (delta) => process.stdout.write(delta),
                (meta) => {
                  const ctx = meta.context as Record<string, unknown> | undefined;
                  if (ctx && Number(ctx.droppedHistoryMessages ?? 0) > 0) {
                    process.stdout.write(
                      `[ctx: ${ctx.policy}, ${ctx.estimatedPromptTokens}/${ctx.budgetTokens} tok, dropped=${ctx.droppedHistoryMessages}] `,
                    );
                  }
                },
                (done) => {
                  process.stdout.write(
                    `\n  (ttft=${done.ttftMs ?? '?'}ms, total=${done.latencyMs ?? '?'}ms)\n\n`,
                  );
                },
              );
            }
          } catch (err) {
            if ((err as Error).name !== 'AbortError') {
              console.error(`\nRequest error: ${(err as Error).message}`);
            }
          } finally {
            activeAbort = null;
          }

          ask();
        });
      };

      ask();
    },
  );

program.parseAsync(process.argv).catch((err) => {
  console.error(err);
  process.exit(1);
});
