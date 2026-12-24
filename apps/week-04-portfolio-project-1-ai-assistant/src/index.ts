import { env } from './config/env.js';
import { createDbPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { createApp } from './server.js';
import { logger } from './services/logger.service.js';

async function bootstrap(): Promise<void> {
  const pool = createDbPool();
  await runMigrations(pool);

  const app = createApp({ pool });
  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        model: env.DEFAULT_MODEL,
        defaultPromptVersion: env.DEFAULT_PROMPT_VERSION,
      },
      `EngOps AI Assistant listening on http://localhost:${env.PORT}`,
    );
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down EngOps AI Assistant...');
    server.close(async () => {
      await pool.end();
      logger.info('PostgreSQL pool closed cleanly');
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.fatal({ err: err instanceof Error ? err.message : String(err) }, 'Bootstrap failed');
  process.exit(1);
});
