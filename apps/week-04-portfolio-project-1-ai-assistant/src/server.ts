import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import { pinoHttp } from 'pino-http';
import { v4 as uuidv4 } from 'uuid';
import type { Pool } from 'pg';
import { env } from './config/env.js';
import { checkDbHealth } from './db/pool.js';
import { IssueRepository } from './db/repositories/issue.repository.js';
import { ConversationRepository } from './db/repositories/conversation.repository.js';
import { ActionRepository } from './db/repositories/action.repository.js';
import { FeedbackRepository } from './db/repositories/feedback.repository.js';
import { UsageRepository } from './db/repositories/usage.repository.js';
import { listPrompts } from './prompts/registry.js';
import {
  ConfirmActionRequestSchema,
  CreateConversationRequestSchema,
  MessageFeedbackRequestSchema,
  StreamMessageRequestSchema,
  TriageIssueRequestSchema,
  UuidParamSchema,
} from './schemas/assistant.schema.js';
import { GeminiLlmProvider, type LlmProvider } from './services/llm.service.js';
import { ToolExecutorService } from './services/tool-executor.service.js';
import { TriageWorkflowService } from './services/triage.service.js';
import { ChatAssistantService } from './services/chat.service.js';
import { logger } from './services/logger.service.js';
import {
  requireUserMiddleware,
  type AuthenticatedRequest,
} from './middleware/auth.middleware.js';
import { errorHandlerMiddleware } from './middleware/error-handler.middleware.js';
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from './errors/app-errors.js';
import { endSseResponse, initSseResponse, writeSseEvent } from './utils/sse.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface ServerDependencies {
  pool: Pool;
  llmProvider?: LlmProvider;
  timeoutMs?: number;
}

function parseOrThrow<T>(
  schema: { safeParse: (input: unknown) => { success: boolean; data?: T; error?: { issues: Array<{ path: (string | number)[]; message: string }> } } },
  input: unknown,
  label: string,
): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationError(
      `Invalid ${label}`,
      parsed.error?.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      })),
    );
  }
  return parsed.data as T;
}

export function createApp(deps: ServerDependencies): Express {
  const app = express();
  const llmProvider = deps.llmProvider ?? new GeminiLlmProvider();

  const issueRepo = new IssueRepository(deps.pool);
  const conversationRepo = new ConversationRepository(deps.pool);
  const actionRepo = new ActionRepository(deps.pool);
  const feedbackRepo = new FeedbackRepository(deps.pool);
  const usageRepo = new UsageRepository(deps.pool);
  const toolExecutor = new ToolExecutorService(issueRepo, actionRepo);
  const triageService = new TriageWorkflowService(
    llmProvider,
    conversationRepo,
    usageRepo,
  );
  const chatService = new ChatAssistantService(
    llmProvider,
    conversationRepo,
    actionRepo,
    usageRepo,
    toolExecutor,
  );

  app.use(express.json({ limit: '64kb' }));

  app.use((req, res, next) => {
    const authReq = req as AuthenticatedRequest;
    const reqId = req.header('x-request-id')?.trim() || uuidv4();
    authReq.requestId = reqId;
    res.setHeader('X-Request-Id', reqId);
    next();
  });

  app.use(
    pinoHttp({
      logger,
      customProps: (req) => ({
        requestId: (req as AuthenticatedRequest).requestId,
      }),
    }),
  );

  // Serve built-in Web Chat & Triage UI
  const publicDir = path.resolve(__dirname, '../public');
  app.use(express.static(publicDir));

  // Public health endpoint
  app.get('/health', async (_req, res, next) => {
    try {
      const dbOk = await checkDbHealth(deps.pool);
      res.status(dbOk ? 200 : 503).json({
        status: dbOk ? 'ok' : 'degraded',
        database: dbOk ? 'connected' : 'unreachable',
        model: llmProvider.defaultModel,
        defaultPromptVersion: env.DEFAULT_PROMPT_VERSION,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      next(err);
    }
  });

  // Public prompt registry metadata
  app.get('/api/prompts', (_req, res) => {
    res.json({
      defaultVersion: env.DEFAULT_PROMPT_VERSION,
      prompts: listPrompts().map((p) => ({
        name: p.name,
        version: p.version,
        hash: p.hash,
        summary: p.summary,
        createdAt: p.createdAt,
      })),
    });
  });

  // Protected API routes (per-user isolation via X-User-Id)
  app.use('/api', requireUserMiddleware);

  app.get('/api/issues', async (_req, res, next) => {
    try {
      const issues = await issueRepo.listAll();
      res.json({ issues });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/conversations', async (req, res, next) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const body = parseOrThrow(
        CreateConversationRequestSchema,
        req.body ?? {},
        'conversation creation payload',
      );
      const conversation = await conversationRepo.create({
        userId: authReq.userId!,
        title: body.title ?? 'New Engineering Session',
        promptVersion: body.promptVersion ?? env.DEFAULT_PROMPT_VERSION,
      });
      res.status(201).json({ conversation });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/conversations', async (req, res, next) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const conversations = await conversationRepo.listByUser(authReq.userId!);
      res.json({ conversations });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/conversations/:id', async (req, res, next) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const conversationId = parseOrThrow(
        UuidParamSchema,
        req.params.id,
        'conversationId',
      );
      const conversation = await conversationRepo.findByIdForUser(
        conversationId,
        authReq.userId!,
      );
      if (!conversation) {
        throw new NotFoundError(`Conversation "${conversationId}" not found`);
      }

      const [messages, pendingActions, feedback] = await Promise.all([
        conversationRepo.listMessages(conversationId),
        actionRepo.listByConversationForUser(conversationId, authReq.userId!),
        feedbackRepo.listByConversationForUser(conversationId, authReq.userId!),
      ]);

      res.json({ conversation, messages, pendingActions, feedback });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/conversations/:id/messages/stream', async (req, res, next) => {
    const authReq = req as AuthenticatedRequest;
    let sseStarted = false;

    try {
      const conversationId = parseOrThrow(
        UuidParamSchema,
        req.params.id,
        'conversationId',
      );
      const body = parseOrThrow(
        StreamMessageRequestSchema,
        req.body,
        'chat message payload',
      );

      const conversation = await conversationRepo.findByIdForUser(
        conversationId,
        authReq.userId!,
      );
      if (!conversation) {
        throw new NotFoundError(`Conversation "${conversationId}" not found`);
      }

      initSseResponse(res);
      sseStarted = true;

      const clientAbort = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) {
          clientAbort.abort();
        }
      });

      await chatService.streamTurn({
        requestId: authReq.requestId!,
        userId: authReq.userId!,
        conversationId,
        content: body.content,
        promptVersion: body.promptVersion,
        clientSignal: clientAbort.signal,
        timeoutMs: deps.timeoutMs,
        callbacks: {
          onMeta: (meta) => writeSseEvent(res, 'meta', meta),
          onToken: (delta) => writeSseEvent(res, 'token', { delta }),
          onToolCall: (entry) => writeSseEvent(res, 'tool_call', entry),
          onToolResult: (entry) => writeSseEvent(res, 'tool_result', entry),
          onConfirmationRequired: (action) =>
            writeSseEvent(res, 'confirmation_required', { action }),
          onDone: (payload) => writeSseEvent(res, 'done', payload),
        },
      });

      endSseResponse(res);
    } catch (err) {
      if (sseStarted) {
        const appErr = err instanceof AppError ? err : null;
        writeSseEvent(res, 'error', {
          code: appErr?.code ?? 'STREAM_ERROR',
          message: appErr?.message ?? 'Stream interrupted due to an upstream error',
          requestId: authReq.requestId,
        });
        endSseResponse(res);
        return;
      }
      next(err);
    }
  });

  // Structured Output Workflow: Engineering Issue Triage
  app.post('/api/workflows/triage-issue', async (req, res, next) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const body = parseOrThrow(
        TriageIssueRequestSchema,
        req.body,
        'issue triage payload',
      );
      const result = await triageService.triageIssue({
        requestId: authReq.requestId!,
        userId: authReq.userId!,
        issueText: body.issueText,
        promptVersion: body.promptVersion,
        conversationId: body.conversationId,
        timeoutMs: deps.timeoutMs,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  // Human-in-the-Loop Pending Actions & Draft Updates
  app.get('/api/actions', async (req, res, next) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const actions = await actionRepo.listByUser(authReq.userId!);
      res.json({ actions });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/actions/:actionId/confirm', async (req, res, next) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const actionId = parseOrThrow(UuidParamSchema, req.params.actionId, 'actionId');
      const body = parseOrThrow(
        ConfirmActionRequestSchema,
        req.body,
        'confirmation payload',
      );
      const outcome = await actionRepo.resolvePendingAction({
        actionId,
        userId: authReq.userId!,
        decision: body.decision,
        reason: body.reason,
      });
      res.status(200).json(outcome);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/drafts', async (req, res, next) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const drafts = await actionRepo.listDraftsByUser(authReq.userId!);
      res.json({ drafts });
    } catch (err) {
      next(err);
    }
  });

  // User Feedback (Helpful / Not Helpful)
  app.post('/api/messages/:messageId/feedback', async (req, res, next) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const messageId = parseOrThrow(UuidParamSchema, req.params.messageId, 'messageId');
      const body = parseOrThrow(
        MessageFeedbackRequestSchema,
        req.body,
        'feedback payload',
      );

      const found = await conversationRepo.findMessageWithOwner(messageId);
      if (!found) {
        throw new NotFoundError(`Message "${messageId}" not found`);
      }
      if (found.ownerUserId !== authReq.userId) {
        throw new ForbiddenError('Cannot submit feedback on another user\'s message');
      }
      if (found.message.role !== 'assistant') {
        throw new ValidationError('Feedback can only be submitted on assistant messages');
      }

      const feedback = await feedbackRepo.upsert({
        messageId,
        userId: authReq.userId!,
        rating: body.rating,
        comment: body.comment,
      });
      res.status(200).json({ feedback });
    } catch (err) {
      next(err);
    }
  });

  // Usage, Tokenomics, and Feedback Analytics
  app.get('/api/analytics/usage', async (req, res, next) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const analytics = await usageRepo.getAnalyticsForUser(authReq.userId!);
      res.json(analytics);
    } catch (err) {
      next(err);
    }
  });

  // Fallback 404 for unknown API routes
  app.use('/api', (req, res) => {
    res.status(404).json({
      error: {
        code: 'ROUTE_NOT_FOUND',
        message: `API route ${req.method} ${req.originalUrl} not found`,
      },
    });
  });

  app.use(errorHandlerMiddleware);
  return app;
}
