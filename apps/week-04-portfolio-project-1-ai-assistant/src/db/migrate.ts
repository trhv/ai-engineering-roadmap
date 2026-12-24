import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { createDbPool } from './pool.js';
import { logger } from '../services/logger.service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function runMigrations(pool: Pool): Promise<void> {
  const sqlPath = path.resolve(__dirname, '../../sql/001_init.sql');
  const sql = await readFile(sqlPath, 'utf8');
  await pool.query(sql);
}

async function main(): Promise<void> {
  const pool = createDbPool();
  try {
    logger.info('Running PostgreSQL migrations for Week 04 EngOps AI Assistant...');
    await runMigrations(pool);
    logger.info('PostgreSQL migrations and seed data applied successfully.');
  } finally {
    await pool.end();
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  main().catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
}
