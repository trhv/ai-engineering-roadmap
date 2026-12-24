import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { pinoHttp } from 'pino-http';
import { v4 as uuidv4 } from 'uuid';
import type { AppEnv } from './config/env.js';
import { checkDatabaseHealth } from './db/pool.js';
import { ConversationRepository } from './db/repositories/conversation.repository.js';
import { IdempotencyRepository } from './db/repositories/idempotency.repository.js';
import { NotFoundError, ValidationError } from './errors/app-errors.js';
import { requireUserMiddleware } from './middleware/auth.middleware.js';
import { errorHandlerMiddleware } from './middleware/error-handler.middleware.js';
import {
  ConversationIdParamSchema,
  CreateConversationSchema,
  DEFAULT_SYSTEM_PROMPT,
  IdempotencyKeySchema,
  SendMessageSchema,
} from './schemas/chat.schema.js';
import { ChatService } from './services/chat.service.js';
import { ContextPolicyService } from './services/context-policy.service.js';
import { IdempotencyService } from './services/idempotency.service.js';
import type { LlmProvider } from './services/llm.service.js';
import { logger } from './services/logger.service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface AppDependencies {
  pool: Pool;
  llmProvider: LlmProvider;
  env: AppEnv;
}

function parseOptionalIdempotencyKey(req: Request): string | undefined {
  const raw = req.header('idempotency-key');
  if (raw === undefined) {
    return undefined;
  }
  const parsed = IdempotencyKeySchema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError(
      parsed.error.issues[0]?.message ?? 'Invalid Idempotency-Key header',
    );
  }
  return parsed.data;
}

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    void fn(req, res, next).catch(next);
  };
}

export function createApp(deps: AppDependencies): Express {
  const app = express();

  const conversationRepo = new ConversationRepository(deps.pool);
  const idempotencyRepo = new IdempotencyRepository(deps.pool);
  const idempotencyService = new IdempotencyService(
    idempotencyRepo,
    deps.env.IDEMPOTENCY_TTL_HOURS,
  );
  const contextPolicyService = new ContextPolicyService();
  const chatService = new ChatService(
    conversationRepo,
    idempotencyService,
    contextPolicyService,
    deps.llmProvider,
    {
      defaultMaxContextTokens: deps.env.MAX_CONTEXT_TOKENS,
      recentMessagesKeep: deps.env.RECENT_MESSAGES_KEEP,
      requestTimeoutMs: deps.env.REQUEST_TIMEOUT_MS,
      maxOutputTokens: deps.env.MAX_OUTPUT_TOKENS,
    },
  );

  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req.headers['x-request-id'] as string) || uuidv4(),
      autoLogging: deps.env.NODE_ENV !== 'test',
    }),
  );

  app.use(express.json({ limit: '256kb' }));

  // Serve interactive streaming UX
  const publicDir = path.resolve(__dirname, '../public');
  app.use(express.static(publicDir));

  // Health check (unauthenticated)
  app.get(
    '/health',
    asyncHandler(async (_req, res) => {
      const db = await checkDatabaseHealth(deps.pool);
      res.status(db.ok ? 200 : 503).json({
        status: db.ok ? 'ok' : 'degraded',
        model: deps.llmProvider.defaultModel,
        database: db,
        contextDefaults: {
          maxContextTokens: deps.env.MAX_CONTEXT_TOKENS,
          recentMessagesKeep: deps.env.RECENT_MESSAGES_KEEP,
        },
        timestamp: new Date().toISOString(),
      });
    }),
  );

  // All conversation routes require authenticated user identity
  const api = express.Router();
  api.use(requireUserMiddleware);

  // POST /api/conversations (supports Idempotency-Key)
  api.post(
    '/conversations',
    asyncHandler(async (req, res) => {
      const userId = req.userId!;
      const idempotencyKey = parseOptionalIdempotencyKey(req);
      const body = CreateConversationSchema.parse(req.body ?? {});
      const endpoint = 'POST /api/conversations';

      const normalizedPayload = {
        title: body.title ?? 'New Conversation',
        contextPolicy: body.contextPolicy,
        systemPrompt: body.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
      };

      if (idempotencyKey) {
        const idem = await idempotencyService.begin({
          userId,
          idempotencyKey,
          endpoint,
          payload: normalizedPayload,
        });

        if (idem.outcome === 'replay') {
          res.setHeader('Idempotency-Replayed', 'true');
          res.status(idem.responseStatus).json(idem.responseBody);
          return;
        }
      }

      try {
        const conversation = await conversationRepo.create({
          userId,
          ...normalizedPayload,
        });

        const responseBody = { conversation };
        if (idempotencyKey) {
          await idempotencyService.complete({
            userId,
            idempotencyKey,
            endpoint,
            responseStatus: 201,
            responseBody,
          });
        }

        res.status(201).json(responseBody);
      } catch (err) {
        if (idempotencyKey) {
          await idempotencyService
            .fail({
              userId,
              idempotencyKey,
              endpoint,
              responseStatus: 500,
              responseBody: { code: 'CONVERSATION_CREATE_FAILED' },
            })
            .catch(() => {});
        }
        throw err;
      }
    }),
  );

  // GET /api/conversations (lists ONLY conversations owned by req.userId)
  api.get(
    '/conversations',
    asyncHandler(async (req, res) => {
      const conversations = await conversationRepo.listByUser(req.userId!);
      res.status(200).json({ conversations });
    }),
  );

  // GET /api/conversations/:id (ownership-enforced)
  api.get(
    '/conversations/:id',
    asyncHandler(async (req, res) => {
      const { id } = ConversationIdParamSchema.parse(req.params);
      const conversation = await conversationRepo.findByIdForUser(id, req.userId!);
      if (!conversation) {
        throw new NotFoundError('Conversation not found');
      }

      const [messages, summary] = await Promise.all([
        conversationRepo.listMessages(conversation.id),
        conversationRepo.getSummary(conversation.id),
      ]);

      res.status(200).json({
        conversation,
        messages,
        summary,
      });
    }),
  );

  // DELETE /api/conversations/:id (ownership-enforced)
  api.delete(
    '/conversations/:id',
    asyncHandler(async (req, res) => {
      const { id } = ConversationIdParamSchema.parse(req.params);
      const deleted = await conversationRepo.deleteForUser(id, req.userId!);
      if (!deleted) {
        throw new NotFoundError('Conversation not found');
      }
      res.status(204).send();
    }),
  );

  // POST /api/conversations/:id/messages (SSE streaming + context policy + cancellation + idempotency)
  api.post(
    '/conversations/:id/messages',
    asyncHandler(async (req, res) => {
      const { id } = ConversationIdParamSchema.parse(req.params);
      const idempotencyKey = parseOptionalIdempotencyKey(req);
      const body = SendMessageSchema.parse(req.body ?? {});

      await chatService.streamMessageTurn({
        userId: req.userId!,
        conversationId: id,
        content: body.content,
        contextPolicyOverride: body.contextPolicy,
        maxContextTokensOverride: body.maxContextTokens,
        idempotencyKey,
        requestId: req.id ? String(req.id) : undefined,
        res,
      });
    }),
  );

  app.use('/api', api);

  // 404 fallback for unknown API routes
  app.use('/api', (_req, _res, next) => {
    next(new NotFoundError('API endpoint not found'));
  });

  app.use(errorHandlerMiddleware);

  return app;
}
