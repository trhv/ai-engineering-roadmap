import type { Pool } from 'pg';
import type { ContextPolicy } from '../../schemas/chat.schema.js';

export type MessageRole = 'user' | 'assistant';
export type MessageStatus = 'completed' | 'cancelled' | 'error';

export interface ConversationRecord {
  id: string;
  userId: string;
  title: string;
  contextPolicy: ContextPolicy;
  systemPrompt: string;
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
}

export interface MessageRecord {
  id: number;
  conversationId: string;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  promptTokens: number | null;
  completionTokens: number | null;
  model: string | null;
  idempotencyKey: string | null;
  createdAt: string;
}

export interface ConversationSummaryRecord {
  conversationId: string;
  summaryText: string;
  coveredUntilMessageId: number;
  updatedAt: string;
}

function mapConversationRow(row: Record<string, unknown>): ConversationRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    title: String(row.title),
    contextPolicy: row.context_policy as ContextPolicy,
    systemPrompt: String(row.system_prompt),
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
    ...(row.message_count !== undefined ? { messageCount: Number(row.message_count) } : {}),
  };
}

function mapMessageRow(row: Record<string, unknown>): MessageRecord {
  return {
    id: Number(row.id),
    conversationId: String(row.conversation_id),
    role: row.role as MessageRole,
    content: String(row.content),
    status: row.status as MessageStatus,
    promptTokens: row.prompt_tokens === null ? null : Number(row.prompt_tokens),
    completionTokens: row.completion_tokens === null ? null : Number(row.completion_tokens),
    model: row.model === null ? null : String(row.model),
    idempotencyKey: row.idempotency_key === null ? null : String(row.idempotency_key),
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

export class ConversationRepository {
  constructor(private readonly pool: Pool) {}

  async create(params: {
    userId: string;
    title: string;
    contextPolicy: ContextPolicy;
    systemPrompt: string;
  }): Promise<ConversationRecord> {
    const result = await this.pool.query(
      `INSERT INTO conversations (user_id, title, context_policy, system_prompt)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [params.userId, params.title, params.contextPolicy, params.systemPrompt],
    );
    return mapConversationRow(result.rows[0]);
  }

  async listByUser(userId: string): Promise<ConversationRecord[]> {
    const result = await this.pool.query(
      `SELECT c.*, COUNT(m.id)::int AS message_count
       FROM conversations c
       LEFT JOIN messages m ON m.conversation_id = c.id
       WHERE c.user_id = $1
       GROUP BY c.id
       ORDER BY c.updated_at DESC`,
      [userId],
    );
    return result.rows.map(mapConversationRow);
  }

  async findByIdForUser(
    conversationId: string,
    userId: string,
  ): Promise<ConversationRecord | null> {
    const result = await this.pool.query(
      `SELECT *
       FROM conversations
       WHERE id = $1 AND user_id = $2`,
      [conversationId, userId],
    );
    if (result.rowCount === 0) {
      return null;
    }
    return mapConversationRow(result.rows[0]);
  }

  async deleteForUser(conversationId: string, userId: string): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM conversations
       WHERE id = $1 AND user_id = $2`,
      [conversationId, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async addMessage(params: {
    conversationId: string;
    role: MessageRole;
    content: string;
    status?: MessageStatus;
    promptTokens?: number | null;
    completionTokens?: number | null;
    model?: string | null;
    idempotencyKey?: string | null;
  }): Promise<MessageRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const insertResult = await client.query(
        `INSERT INTO messages (
           conversation_id,
           role,
           content,
           status,
           prompt_tokens,
           completion_tokens,
           model,
           idempotency_key
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [
          params.conversationId,
          params.role,
          params.content,
          params.status ?? 'completed',
          params.promptTokens ?? null,
          params.completionTokens ?? null,
          params.model ?? null,
          params.idempotencyKey ?? null,
        ],
      );

      await client.query(
        `UPDATE conversations
         SET updated_at = NOW()
         WHERE id = $1`,
        [params.conversationId],
      );

      await client.query('COMMIT');
      return mapMessageRow(insertResult.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listMessages(conversationId: string): Promise<MessageRecord[]> {
    const result = await this.pool.query(
      `SELECT *
       FROM messages
       WHERE conversation_id = $1
       ORDER BY id ASC`,
      [conversationId],
    );
    return result.rows.map(mapMessageRow);
  }

  async findUserMessageByIdempotencyKey(
    conversationId: string,
    idempotencyKey: string,
  ): Promise<MessageRecord | null> {
    const result = await this.pool.query(
      `SELECT *
       FROM messages
       WHERE conversation_id = $1
         AND role = 'user'
         AND idempotency_key = $2
       ORDER BY id DESC
       LIMIT 1`,
      [conversationId, idempotencyKey],
    );
    if (result.rowCount === 0) {
      return null;
    }
    return mapMessageRow(result.rows[0]);
  }

  async getSummary(conversationId: string): Promise<ConversationSummaryRecord | null> {
    const result = await this.pool.query(
      `SELECT conversation_id, summary_text, covered_until_message_id, updated_at
       FROM conversation_summaries
       WHERE conversation_id = $1`,
      [conversationId],
    );
    if (result.rowCount === 0) {
      return null;
    }
    const row = result.rows[0];
    return {
      conversationId: String(row.conversation_id),
      summaryText: String(row.summary_text),
      coveredUntilMessageId: Number(row.covered_until_message_id),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  async upsertSummary(params: {
    conversationId: string;
    summaryText: string;
    coveredUntilMessageId: number;
  }): Promise<ConversationSummaryRecord> {
    const result = await this.pool.query(
      `INSERT INTO conversation_summaries (conversation_id, summary_text, covered_until_message_id, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (conversation_id)
       DO UPDATE SET
         summary_text = EXCLUDED.summary_text,
         covered_until_message_id = EXCLUDED.covered_until_message_id,
         updated_at = NOW()
       RETURNING conversation_id, summary_text, covered_until_message_id, updated_at`,
      [params.conversationId, params.summaryText, params.coveredUntilMessageId],
    );
    const row = result.rows[0];
    return {
      conversationId: String(row.conversation_id),
      summaryText: String(row.summary_text),
      coveredUntilMessageId: Number(row.covered_until_message_id),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }
}
