import type { ModelMessage } from 'ai';
import { env } from '../config/env.js';
import { getPrompt, type PromptVersion } from '../prompts/registry.js';
import type {
  ConversationRepository,
  MessageRecord,
  ToolCallLogEntry,
} from '../db/repositories/conversation.repository.js';
import type {
  ActionRepository,
  PendingActionRecord,
} from '../db/repositories/action.repository.js';
import type { UsageRepository } from '../db/repositories/usage.repository.js';
import type { LlmProvider } from './llm.service.js';
import type { ToolExecutorService } from './tool-executor.service.js';
import { NotFoundError, TimeoutError } from '../errors/app-errors.js';
import { logger } from './logger.service.js';

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function applyContextWindowBudget(
  history: MessageRecord[],
  maxContextTokens: number,
): { messages: ModelMessage[]; droppedCount: number; estimatedTokens: number } {
  const eligible = history.filter(
    (m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim().length > 0,
  );

  const selected: ModelMessage[] = [];
  let runningTokens = 0;

  for (let i = eligible.length - 1; i >= 0; i--) {
    const msg = eligible[i];
    const cost = estimateTokens(msg.content) + 6;
    if (selected.length > 0 && runningTokens + cost > maxContextTokens) {
      break;
    }
    selected.unshift({ role: msg.role as 'user' | 'assistant', content: msg.content });
    runningTokens += cost;
  }

  return {
    messages: selected,
    droppedCount: eligible.length - selected.length,
    estimatedTokens: runningTokens,
  };
}

export interface StreamTurnCallbacks {
  onMeta: (meta: {
    conversationId: string;
    userMessageId: string;
    model: string;
    promptVersion: PromptVersion;
    promptHash: string;
    droppedHistoryMessages: number;
  }) => void;
  onToken: (delta: string) => void;
  onToolCall: (entry: { toolName: string; args: Record<string, unknown> }) => void;
  onToolResult: (entry: ToolCallLogEntry) => void;
  onConfirmationRequired: (action: PendingActionRecord) => void;
  onDone: (payload: {
    messageId: string;
    status: 'completed' | 'partial';
    model: string;
    promptVersion: PromptVersion;
    promptHash: string;
    promptTokens: number | null;
    completionTokens: number | null;
    latencyMs: number;
    toolCalls: ToolCallLogEntry[];
    pendingActions: PendingActionRecord[];
  }) => void;
}

export class ChatAssistantService {
  constructor(
    private readonly llmProvider: LlmProvider,
    private readonly conversationRepo: ConversationRepository,
    private readonly actionRepo: ActionRepository,
    private readonly usageRepo: UsageRepository,
    private readonly toolExecutor: ToolExecutorService,
  ) {}

  async streamTurn(input: {
    requestId: string;
    userId: string;
    conversationId: string;
    content: string;
    promptVersion?: PromptVersion;
    clientSignal?: AbortSignal;
    timeoutMs?: number;
    callbacks: StreamTurnCallbacks;
  }): Promise<void> {
    const startMs = Date.now();
    const conversation = await this.conversationRepo.findByIdForUser(
      input.conversationId,
      input.userId,
    );
    if (!conversation) {
      throw new NotFoundError(`Conversation "${input.conversationId}" not found`);
    }

    const promptVersion = input.promptVersion ?? conversation.promptVersion;
    const promptDef = getPrompt('assistant_chat', promptVersion);

    const userMsg = await this.conversationRepo.appendMessage({
      conversationId: conversation.id,
      role: 'user',
      content: input.content,
    });

    const history = await this.conversationRepo.listMessages(conversation.id);
    const contextWindow = applyContextWindowBudget(history, env.MAX_CONTEXT_TOKENS);

    const combinedController = new AbortController();
    let timedOut = false;
    let clientCancelled = false;

    const onClientAbort = () => {
      clientCancelled = true;
      combinedController.abort();
    };
    if (input.clientSignal) {
      if (input.clientSignal.aborted) {
        onClientAbort();
      } else {
        input.clientSignal.addEventListener('abort', onClientAbort, { once: true });
      }
    }

    const timeoutMs = input.timeoutMs ?? env.REQUEST_TIMEOUT_MS;
    const timer = setTimeout(() => {
      timedOut = true;
      combinedController.abort();
    }, timeoutMs);

    const toolCalls: ToolCallLogEntry[] = [];
    const stagedActions: PendingActionRecord[] = [];
    let accumulatedText = '';

    try {
      const handle = this.llmProvider.streamChat({
        system: promptDef.systemPrompt,
        messages: contextWindow.messages,
        abortSignal: combinedController.signal,
        executeTool: async (toolName, args) => {
          const result = await this.toolExecutor.executeTool(toolName, args, {
            userId: input.userId,
            conversationId: conversation.id,
          });
          toolCalls.push(result.logEntry);
          input.callbacks.onToolResult(result.logEntry);
          if (result.pendingAction) {
            stagedActions.push(result.pendingAction);
            input.callbacks.onConfirmationRequired(result.pendingAction);
          }
          return result;
        },
      });

      input.callbacks.onMeta({
        conversationId: conversation.id,
        userMessageId: userMsg.id,
        model: handle.model,
        promptVersion: promptDef.version,
        promptHash: promptDef.hash,
        droppedHistoryMessages: contextWindow.droppedCount,
      });

      for await (const event of handle.events) {
        if (combinedController.signal.aborted) {
          break;
        }
        if (event.type === 'text-delta') {
          accumulatedText += event.textDelta;
          input.callbacks.onToken(event.textDelta);
        } else if (event.type === 'tool-call') {
          input.callbacks.onToolCall({
            toolName: event.toolName,
            args: event.args,
          });
        }
      }

      const latencyMs = Date.now() - startMs;
      const usage = await handle.getUsage();

      if (timedOut) {
        throw new TimeoutError(`Streaming chat timed out after ${timeoutMs}ms`);
      }

      const status = clientCancelled ? 'partial' : 'completed';
      const assistantContent =
        accumulatedText.trim().length > 0
          ? accumulatedText
          : stagedActions.length > 0
            ? `I have staged ${stagedActions.length} draft update(s) for your human confirmation before saving.`
            : clientCancelled
              ? '[Response cancelled by client]'
              : '[No textual response generated]';

      const assistantMsg = await this.conversationRepo.appendMessage({
        conversationId: conversation.id,
        role: 'assistant',
        content: assistantContent,
        toolCalls: toolCalls.length > 0 ? toolCalls : null,
        status,
        model: handle.model,
        promptVersion: promptDef.version,
        promptHash: promptDef.hash,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        latencyMs,
      });

      if (stagedActions.length > 0) {
        await this.actionRepo.attachMessageId(
          stagedActions.map((a) => a.id),
          assistantMsg.id,
        );
      }

      await this.usageRepo.record({
        requestId: input.requestId,
        userId: input.userId,
        conversationId: conversation.id,
        workflowType: 'chat',
        model: handle.model,
        promptName: promptDef.name,
        promptVersion: promptDef.version,
        promptHash: promptDef.hash,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        latencyMs,
        status: clientCancelled ? 'cancelled' : 'completed',
      });

      logger.info(
        {
          requestId: input.requestId,
          userId: input.userId,
          conversationId: conversation.id,
          model: handle.model,
          promptVersion: promptDef.version,
          promptHash: promptDef.hash,
          toolCallCount: toolCalls.length,
          stagedActionCount: stagedActions.length,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          latencyMs,
          status,
        },
        'Finished streaming assistant turn',
      );

      if (!clientCancelled) {
        input.callbacks.onDone({
          messageId: assistantMsg.id,
          status,
          model: handle.model,
          promptVersion: promptDef.version,
          promptHash: promptDef.hash,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          latencyMs,
          toolCalls,
          pendingActions: stagedActions,
        });
      }
    } catch (err) {
      const latencyMs = Date.now() - startMs;

      if (clientCancelled) {
        if (accumulatedText.trim().length > 0) {
          await this.conversationRepo
            .appendMessage({
              conversationId: conversation.id,
              role: 'assistant',
              content: accumulatedText,
              toolCalls: toolCalls.length > 0 ? toolCalls : null,
              status: 'partial',
              model: this.llmProvider.defaultModel,
              promptVersion: promptDef.version,
              promptHash: promptDef.hash,
              latencyMs,
            })
            .catch(() => {});
        }
        await this.usageRepo
          .record({
            requestId: input.requestId,
            userId: input.userId,
            conversationId: conversation.id,
            workflowType: 'chat',
            model: this.llmProvider.defaultModel,
            promptName: promptDef.name,
            promptVersion: promptDef.version,
            promptHash: promptDef.hash,
            promptTokens: null,
            completionTokens: null,
            latencyMs,
            status: 'cancelled',
          })
          .catch(() => {});
        return;
      }

      const errorCode = timedOut ? 'LLM_TIMEOUT' : 'UPSTREAM_LLM_ERROR';
      await this.usageRepo
        .record({
          requestId: input.requestId,
          userId: input.userId,
          conversationId: conversation.id,
          workflowType: 'chat',
          model: this.llmProvider.defaultModel,
          promptName: promptDef.name,
          promptVersion: promptDef.version,
          promptHash: promptDef.hash,
          promptTokens: null,
          completionTokens: null,
          latencyMs,
          status: 'failed',
          errorCode,
        })
        .catch(() => {});

      if (timedOut) {
        throw new TimeoutError(`Streaming chat timed out after ${timeoutMs}ms`, err);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (input.clientSignal) {
        input.clientSignal.removeEventListener('abort', onClientAbort);
      }
    }
  }
}
