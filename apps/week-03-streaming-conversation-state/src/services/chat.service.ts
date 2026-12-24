import type { Response } from 'express';
import type { ConversationRepository } from '../db/repositories/conversation.repository.js';
import { NotFoundError } from '../errors/app-errors.js';
import type { ContextPolicy } from '../schemas/chat.schema.js';
import { endSseResponse, initSseResponse, writeSseEvent } from '../utils/sse.js';
import type { ContextPolicyService, ContextTelemetry } from './context-policy.service.js';
import type { IdempotencyService } from './idempotency.service.js';
import type { LlmProvider, LlmUsage } from './llm.service.js';
import { logger } from './logger.service.js';

export interface CachedStreamReplayPayload {
  conversationId: string;
  userMessageId: number;
  assistantMessageId: number;
  content: string;
  model: string;
  usage: LlmUsage;
  context: ContextTelemetry;
}

export interface ChatServiceConfig {
  defaultMaxContextTokens: number;
  recentMessagesKeep: number;
  requestTimeoutMs: number;
  maxOutputTokens: number;
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'AbortError' ||
    err.message.toLowerCase().includes('abort') ||
    err.message.toLowerCase().includes('cancelled')
  );
}

export class ChatService {
  constructor(
    private readonly conversationRepo: ConversationRepository,
    private readonly idempotencyService: IdempotencyService,
    private readonly contextPolicyService: ContextPolicyService,
    private readonly llmProvider: LlmProvider,
    private readonly config: ChatServiceConfig,
  ) {}

  async streamMessageTurn(params: {
    userId: string;
    conversationId: string;
    content: string;
    contextPolicyOverride?: ContextPolicy;
    maxContextTokensOverride?: number;
    idempotencyKey?: string;
    requestId?: string;
    res: Response;
  }): Promise<void> {
    const {
      userId,
      conversationId,
      content,
      contextPolicyOverride,
      maxContextTokensOverride,
      idempotencyKey,
      requestId,
      res,
    } = params;

    // 1. Ownership check BEFORE touching idempotency or message tables (OWASP BOLA defense)
    const conversation = await this.conversationRepo.findByIdForUser(conversationId, userId);
    if (!conversation) {
      throw new NotFoundError('Conversation not found');
    }

    const effectivePolicy: ContextPolicy = contextPolicyOverride ?? conversation.contextPolicy;
    const effectiveBudget = maxContextTokensOverride ?? this.config.defaultMaxContextTokens;
    const endpointKey = `POST /api/conversations/${conversationId}/messages`;

    // 2. Idempotency check (if Idempotency-Key header is provided)
    if (idempotencyKey) {
      const idemResult = await this.idempotencyService.begin({
        userId,
        idempotencyKey,
        endpoint: endpointKey,
        payload: {
          content,
          contextPolicy: effectivePolicy,
          maxContextTokens: effectiveBudget,
        },
      });

      if (idemResult.outcome === 'replay') {
        const cached = idemResult.responseBody as CachedStreamReplayPayload;
        initSseResponse(res);
        writeSseEvent(res, 'meta', {
          conversationId,
          userMessageId: cached.userMessageId,
          model: cached.model,
          replayed: true,
          context: cached.context,
        });
        if (cached.content) {
          writeSseEvent(res, 'delta', { text: cached.content });
        }
        writeSseEvent(res, 'done', {
          conversationId,
          userMessageId: cached.userMessageId,
          assistantMessageId: cached.assistantMessageId,
          status: 'completed',
          replayed: true,
          model: cached.model,
          usage: cached.usage,
          context: cached.context,
        });
        endSseResponse(res);
        return;
      }
    }

    const startedAt = Date.now();
    const abortController = new AbortController();
    let abortReason: 'client_disconnected' | 'timeout' | null = null;

    const timeoutHandle = setTimeout(() => {
      if (!abortController.signal.aborted) {
        abortReason = 'timeout';
        abortController.abort('timeout');
      }
    }, this.config.requestTimeoutMs);

    // Express/Node nuance: `res.on('close')` before `res.writableEnded` specifically signals
    // an early client disconnect (unlike `req.on('close')` which fires once the JSON body is read).
    const onClientClose = () => {
      if (!res.writableEnded && !abortController.signal.aborted) {
        abortReason = 'client_disconnected';
        abortController.abort('client_disconnected');
      }
    };
    res.on('close', onClientClose);

    let accumulatedText = '';
    let ttftMs: number | null = null;
    let userMessageId: number | null = null;
    let headersInitialized = false;

    try {
      // 3. Persist the incoming user message first (or reuse it on retry after prior failure)
      const existingUserMsg = idempotencyKey
        ? await this.conversationRepo.findUserMessageByIdempotencyKey(
            conversationId,
            idempotencyKey,
          )
        : null;

      const userMessage =
        existingUserMsg ??
        (await this.conversationRepo.addMessage({
          conversationId,
          role: 'user',
          content,
          status: 'completed',
          idempotencyKey: idempotencyKey ?? null,
        }));
      userMessageId = userMessage.id;

      // 4. Load full history & rolling summary, then apply selected context policy
      const [history, existingSummary] = await Promise.all([
        this.conversationRepo.listMessages(conversationId),
        this.conversationRepo.getSummary(conversationId),
      ]);

      const builtContext = await this.contextPolicyService.buildContext({
        policy: effectivePolicy,
        systemPrompt: conversation.systemPrompt,
        history,
        latestUserMessage: userMessage,
        maxContextTokens: effectiveBudget,
        recentMessagesKeep: this.config.recentMessagesKeep,
        existingSummary,
        summarizer: (input) => this.llmProvider.summarize(input),
        abortSignal: abortController.signal,
      });

      if (builtContext.updatedSummary) {
        await this.conversationRepo.upsertSummary({
          conversationId,
          summaryText: builtContext.updatedSummary.summaryText,
          coveredUntilMessageId: builtContext.updatedSummary.coveredUntilMessageId,
        });
      }

      // 5. Open SSE response stream and emit metadata frame
      initSseResponse(res);
      headersInitialized = true;

      const streamHandle = this.llmProvider.streamReply({
        system: builtContext.system,
        messages: builtContext.messages,
        maxTokens: this.config.maxOutputTokens,
        abortSignal: abortController.signal,
      });

      writeSseEvent(res, 'meta', {
        conversationId,
        userMessageId,
        model: streamHandle.model,
        replayed: false,
        context: builtContext.telemetry,
      });

      // 6. Stream token deltas to the client
      for await (const delta of streamHandle.textStream) {
        if (abortController.signal.aborted) {
          break;
        }
        if (delta.length === 0) {
          continue;
        }
        if (ttftMs === null) {
          ttftMs = Date.now() - startedAt;
        }
        accumulatedText += delta;
        writeSseEvent(res, 'delta', { text: delta });
      }

      // 7. Handle cancellation if aborted mid-stream without throwing
      if (abortController.signal.aborted) {
        await this.handleAbort({
          abortReason,
          userId,
          conversationId,
          userMessageId,
          accumulatedText,
          model: streamHandle.model,
          idempotencyKey,
          endpointKey,
          res,
          requestId,
        });
        return;
      }

      // 8. Normal completion: persist assistant message & finalize idempotency cache
      const usage = await streamHandle.getUsage();
      const latencyMs = Date.now() - startedAt;

      const assistantMessage = await this.conversationRepo.addMessage({
        conversationId,
        role: 'assistant',
        content: accumulatedText,
        status: 'completed',
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        model: streamHandle.model,
        idempotencyKey: idempotencyKey ?? null,
      });

      const replayPayload: CachedStreamReplayPayload = {
        conversationId,
        userMessageId,
        assistantMessageId: assistantMessage.id,
        content: accumulatedText,
        model: streamHandle.model,
        usage,
        context: builtContext.telemetry,
      };

      if (idempotencyKey) {
        await this.idempotencyService.complete({
          userId,
          idempotencyKey,
          endpoint: endpointKey,
          responseStatus: 200,
          responseBody: replayPayload,
        });
      }

      logger.info(
        {
          requestId,
          conversationId,
          userId,
          model: streamHandle.model,
          policy: effectivePolicy,
          ttftMs,
          latencyMs,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          droppedMessages: builtContext.telemetry.droppedHistoryMessages,
        },
        'Completed streamed chat turn',
      );

      writeSseEvent(res, 'done', {
        ...replayPayload,
        status: 'completed',
        replayed: false,
        ttftMs,
        latencyMs,
      });
      endSseResponse(res);
    } catch (err) {
      if (abortController.signal.aborted || isAbortError(err)) {
        await this.handleAbort({
          abortReason: abortReason ?? 'client_disconnected',
          userId,
          conversationId,
          userMessageId,
          accumulatedText,
          model: this.llmProvider.defaultModel,
          idempotencyKey,
          endpointKey,
          res,
          requestId,
        });
        return;
      }

      logger.error(
        { err, requestId, conversationId, userId },
        'Error during streamed chat turn',
      );

      if (accumulatedText.trim().length > 0) {
        await this.conversationRepo
          .addMessage({
            conversationId,
            role: 'assistant',
            content: accumulatedText,
            status: 'error',
            model: this.llmProvider.defaultModel,
            idempotencyKey: idempotencyKey ?? null,
          })
          .catch((persistErr) => {
            logger.error({ err: persistErr, conversationId }, 'Failed to persist partial error output');
          });
      }

      if (idempotencyKey) {
        await this.idempotencyService
          .fail({
            userId,
            idempotencyKey,
            endpoint: endpointKey,
            responseStatus: 502,
            responseBody: {
              code: 'LLM_UPSTREAM_ERROR',
              message: 'Upstream model request failed',
            },
          })
          .catch(() => {});
      }

      if (headersInitialized) {
        writeSseEvent(res, 'error', {
          code: 'LLM_UPSTREAM_ERROR',
          message: 'Upstream model request failed. You may safely retry with the same Idempotency-Key.',
        });
        endSseResponse(res);
      } else {
        throw err;
      }
    } finally {
      clearTimeout(timeoutHandle);
      res.off('close', onClientClose);
    }
  }

  private async handleAbort(params: {
    abortReason: 'client_disconnected' | 'timeout' | null;
    userId: string;
    conversationId: string;
    userMessageId: number | null;
    accumulatedText: string;
    model: string;
    idempotencyKey?: string;
    endpointKey: string;
    res: Response;
    requestId?: string;
  }): Promise<void> {
    const isTimeout = params.abortReason === 'timeout';
    const status = isTimeout ? 'error' : 'cancelled';

    let savedAssistantId: number | null = null;
    if (params.accumulatedText.trim().length > 0) {
      const saved = await this.conversationRepo.addMessage({
        conversationId: params.conversationId,
        role: 'assistant',
        content: params.accumulatedText,
        status,
        model: params.model,
        idempotencyKey: params.idempotencyKey ?? null,
      });
      savedAssistantId = saved.id;
    }

    if (params.idempotencyKey) {
      await this.idempotencyService
        .fail({
          userId: params.userId,
          idempotencyKey: params.idempotencyKey,
          endpoint: params.endpointKey,
          responseStatus: isTimeout ? 504 : 499,
          responseBody: {
            code: isTimeout ? 'LLM_TIMEOUT' : 'STREAM_CANCELLED',
            partialAssistantMessageId: savedAssistantId,
          },
        })
        .catch(() => {});
    }

    logger.info(
      {
        requestId: params.requestId,
        conversationId: params.conversationId,
        userId: params.userId,
        reason: params.abortReason ?? 'client_disconnected',
        partialChars: params.accumulatedText.length,
        savedAssistantId,
      },
      'Stream aborted cleanly',
    );

    if (isTimeout) {
      writeSseEvent(params.res, 'error', {
        code: 'LLM_TIMEOUT',
        message: 'Model response timed out',
        partialAssistantMessageId: savedAssistantId,
      });
    } else {
      writeSseEvent(params.res, 'cancelled', {
        conversationId: params.conversationId,
        assistantMessageId: savedAssistantId,
        partialLength: params.accumulatedText.length,
      });
    }
    endSseResponse(params.res);
  }
}
