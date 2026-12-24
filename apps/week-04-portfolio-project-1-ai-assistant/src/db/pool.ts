import { Pool, type PoolConfig } from 'pg';
import { env } from '../config/env.js';

export function createDbPool(connectionString?: string): Pool {
  const config: PoolConfig = {
    connectionString: connectionString ?? env.DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  };
  return new Pool(config);
}

export async function checkDbHealth(pool: Pool): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}
