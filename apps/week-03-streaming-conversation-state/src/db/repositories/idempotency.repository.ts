import type { Pool } from 'pg';

export type IdempotencyStatus = 'in_progress' | 'completed' | 'failed';

export interface IdempotencyRecord {
  userId: string;
  idempotencyKey: string;
  endpoint: string;
  requestHash: string;
  status: IdempotencyStatus;
  responseStatus: number | null;
  responseBody: unknown;
  createdAt: string;
  updatedAt: string;
}

function mapRow(row: Record<string, unknown>): IdempotencyRecord {
  return {
    userId: String(row.user_id),
    idempotencyKey: String(row.idempotency_key),
    endpoint: String(row.endpoint),
    requestHash: String(row.request_hash),
    status: row.status as IdempotencyStatus,
    responseStatus: row.response_status === null ? null : Number(row.response_status),
    responseBody: row.response_body ?? null,
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

export class IdempotencyRepository {
  constructor(private readonly pool: Pool) {}

  async tryInsertInProgress(params: {
    userId: string;
    idempotencyKey: string;
    endpoint: string;
    requestHash: string;
  }): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO idempotency_keys (
         user_id,
         idempotency_key,
         endpoint,
         request_hash,
         status
       )
       VALUES ($1, $2, $3, $4, 'in_progress')
       ON CONFLICT (user_id, idempotency_key, endpoint) DO NOTHING
       RETURNING idempotency_key`,
      [params.userId, params.idempotencyKey, params.endpoint, params.requestHash],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async find(params: {
    userId: string;
    idempotencyKey: string;
    endpoint: string;
  }): Promise<IdempotencyRecord | null> {
    const result = await this.pool.query(
      `SELECT *
       FROM idempotency_keys
       WHERE user_id = $1 AND idempotency_key = $2 AND endpoint = $3`,
      [params.userId, params.idempotencyKey, params.endpoint],
    );
    if (result.rowCount === 0) {
      return null;
    }
    return mapRow(result.rows[0]);
  }

  async tryReclaimFailed(params: {
    userId: string;
    idempotencyKey: string;
    endpoint: string;
    requestHash: string;
  }): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE idempotency_keys
       SET status = 'in_progress',
           response_status = NULL,
           response_body = NULL,
           updated_at = NOW()
       WHERE user_id = $1
         AND idempotency_key = $2
         AND endpoint = $3
         AND request_hash = $4
         AND status = 'failed'
       RETURNING idempotency_key`,
      [params.userId, params.idempotencyKey, params.endpoint, params.requestHash],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async deleteExpired(params: {
    userId: string;
    idempotencyKey: string;
    endpoint: string;
    ttlHours: number;
  }): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM idempotency_keys
       WHERE user_id = $1
         AND idempotency_key = $2
         AND endpoint = $3
         AND created_at < NOW() - ($4::int * INTERVAL '1 hour')`,
      [params.userId, params.idempotencyKey, params.endpoint, params.ttlHours],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markCompleted(params: {
    userId: string;
    idempotencyKey: string;
    endpoint: string;
    responseStatus: number;
    responseBody: unknown;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE idempotency_keys
       SET status = 'completed',
           response_status = $4,
           response_body = $5::jsonb,
           updated_at = NOW()
       WHERE user_id = $1 AND idempotency_key = $2 AND endpoint = $3`,
      [
        params.userId,
        params.idempotencyKey,
        params.endpoint,
        params.responseStatus,
        JSON.stringify(params.responseBody),
      ],
    );
  }

  async markFailed(params: {
    userId: string;
    idempotencyKey: string;
    endpoint: string;
    responseStatus: number;
    responseBody: unknown;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE idempotency_keys
       SET status = 'failed',
           response_status = $4,
           response_body = $5::jsonb,
           updated_at = NOW()
       WHERE user_id = $1 AND idempotency_key = $2 AND endpoint = $3`,
      [
        params.userId,
        params.idempotencyKey,
        params.endpoint,
        params.responseStatus,
        JSON.stringify(params.responseBody),
      ],
    );
  }
}
