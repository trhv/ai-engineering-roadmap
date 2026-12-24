import { createHash } from 'node:crypto';
import type { IdempotencyRepository } from '../db/repositories/idempotency.repository.js';
import {
  IdempotencyConflictError,
  IdempotencyMismatchError,
} from '../errors/app-errors.js';

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        sorted[key] = canonicalize(v);
      }
    }
    return sorted;
  }
  return value;
}

export function hashRequestPayload(payload: unknown): string {
  const canonical = JSON.stringify(canonicalize(payload));
  return createHash('sha256').update(canonical).digest('hex');
}

export type BeginIdempotencyResult =
  | { outcome: 'acquired'; requestHash: string }
  | { outcome: 'replay'; responseStatus: number; responseBody: unknown };

export class IdempotencyService {
  constructor(
    private readonly repository: IdempotencyRepository,
    private readonly ttlHours: number = 24,
  ) {}

  async begin(params: {
    userId: string;
    idempotencyKey: string;
    endpoint: string;
    payload: unknown;
  }): Promise<BeginIdempotencyResult> {
    const requestHash = hashRequestPayload(params.payload);

    const inserted = await this.repository.tryInsertInProgress({
      userId: params.userId,
      idempotencyKey: params.idempotencyKey,
      endpoint: params.endpoint,
      requestHash,
    });

    if (inserted) {
      return { outcome: 'acquired', requestHash };
    }

    const existing = await this.repository.find({
      userId: params.userId,
      idempotencyKey: params.idempotencyKey,
      endpoint: params.endpoint,
    });

    if (!existing) {
      // Rare race where a row expired/deleted between INSERT and SELECT
      const retryInsert = await this.repository.tryInsertInProgress({
        userId: params.userId,
        idempotencyKey: params.idempotencyKey,
        endpoint: params.endpoint,
        requestHash,
      });
      if (retryInsert) {
        return { outcome: 'acquired', requestHash };
      }
      throw new IdempotencyConflictError();
    }

    // Check TTL expiration
    const ageMs = Date.now() - new Date(existing.createdAt).getTime();
    if (ageMs > this.ttlHours * 60 * 60 * 1000) {
      const deleted = await this.repository.deleteExpired({
        userId: params.userId,
        idempotencyKey: params.idempotencyKey,
        endpoint: params.endpoint,
        ttlHours: this.ttlHours,
      });
      if (deleted) {
        const reacquired = await this.repository.tryInsertInProgress({
          userId: params.userId,
          idempotencyKey: params.idempotencyKey,
          endpoint: params.endpoint,
          requestHash,
        });
        if (reacquired) {
          return { outcome: 'acquired', requestHash };
        }
      }
    }

    if (existing.requestHash !== requestHash) {
      throw new IdempotencyMismatchError();
    }

    if (existing.status === 'completed') {
      return {
        outcome: 'replay',
        responseStatus: existing.responseStatus ?? 200,
        responseBody: existing.responseBody,
      };
    }

    if (existing.status === 'failed') {
      const reclaimed = await this.repository.tryReclaimFailed({
        userId: params.userId,
        idempotencyKey: params.idempotencyKey,
        endpoint: params.endpoint,
        requestHash,
      });
      if (reclaimed) {
        return { outcome: 'acquired', requestHash };
      }
    }

    throw new IdempotencyConflictError();
  }

  async complete(params: {
    userId: string;
    idempotencyKey: string;
    endpoint: string;
    responseStatus: number;
    responseBody: unknown;
  }): Promise<void> {
    await this.repository.markCompleted(params);
  }

  async fail(params: {
    userId: string;
    idempotencyKey: string;
    endpoint: string;
    responseStatus: number;
    responseBody: unknown;
  }): Promise<void> {
    await this.repository.markFailed(params);
  }
}
