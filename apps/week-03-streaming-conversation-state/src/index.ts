import { env } from './config/env.js';
import { runMigrations } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { createApp } from './server.js';
import { GeminiLlmProvider } from './services/llm.service.js';
import { logger } from './services/logger.service.js';

async function bootstrap(): Promise<void> {
  const pool = createPool(env.DATABASE_URL);
  await runMigrations(pool);

  const llmProvider = new GeminiLlmProvider({
    apiKey: env.GOOGLE_GENERATIVE_AI_API_KEY,
    defaultModel: env.DEFAULT_MODEL,
  });

  const app = createApp({ pool, llmProvider, env });

  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        model: env.DEFAULT_MODEL,
        maxContextTokens: env.MAX_CONTEXT_TOKENS,
        uiUrl: `http://localhost:${env.PORT}`,
      },
      'Week 03 Streaming & Conversation State server started',
    );
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down server gracefully...');
    server.close(async () => {
      await pool.end();
      logger.info('PostgreSQL pool closed. Goodbye.');
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.error({ err }, 'Fatal error during server startup');
  process.exit(1);
});
