import { Pool, type PoolConfig } from 'pg';
import { env } from '../config/env.js';
import { logger } from '../services/logger.service.js';

export function createPool(connectionString: string = env.DATABASE_URL): Pool {
  const config: PoolConfig = {
    connectionString,
    max: 15,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  };

  const pool = new Pool(config);

  pool.on('error', (err) => {
    logger.error({ err }, 'Unexpected PostgreSQL idle client error');
  });

  return pool;
}

export async function checkDatabaseHealth(pool: Pool): Promise<{ ok: boolean; latencyMs: number }> {
  const start = Date.now();
  try {
    await pool.query('SELECT 1');
    return { ok: true, latencyMs: Date.now() - start };
  } catch {
    return { ok: false, latencyMs: Date.now() - start };
  }
}
