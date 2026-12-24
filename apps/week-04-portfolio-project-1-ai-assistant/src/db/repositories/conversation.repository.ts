import { v4 as uuidv4 } from 'uuid';
import type { Pool } from 'pg';
import type { PromptVersion } from '../../prompts/registry.js';

export interface ConversationRecord {
  id: string;
  userId: string;
  title: string;
  promptVersion: PromptVersion;
  createdAt: string;
  updatedAt: string;
}

export interface ToolCallLogEntry {
  toolName: string;
  mode: 'read' | 'staged_write';
  args: Record<string, unknown>;
  outcome: 'executed' | 'staged_for_confirmation' | 'denied';
  summary: string;
  pendingActionId?: string;
}

export interface MessageRecord {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  toolCalls: ToolCallLogEntry[] | null;
  structuredOutput: unknown | null;
  status: 'completed' | 'partial' | 'failed';
  model: string | null;
  promptVersion: string | null;
  promptHash: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  latencyMs: number | null;
  createdAt: string;
}

interface ConversationRow {
  id: string;
  user_id: string;
  title: string;
  prompt_version: PromptVersion;
  created_at: Date;
  updated_at: Date;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  tool_calls_json: ToolCallLogEntry[] | null;
  structured_output_json: unknown | null;
  status: 'completed' | 'partial' | 'failed';
  model: string | null;
  prompt_version: string | null;
  prompt_hash: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  latency_ms: number | null;
  created_at: Date;
}

function mapConversation(row: ConversationRow): ConversationRecord {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    promptVersion: row.prompt_version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapMessage(row: MessageRow): MessageRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    content: row.content,
    toolCalls: row.tool_calls_json ?? null,
    structuredOutput: row.structured_output_json ?? null,
    status: row.status,
    model: row.model,
    promptVersion: row.prompt_version,
    promptHash: row.prompt_hash,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    latencyMs: row.latency_ms,
    createdAt: row.created_at.toISOString(),
  };
}

export class ConversationRepository {
  constructor(private readonly pool: Pool) {}

  async create(input: {
    userId: string;
    title: string;
    promptVersion: PromptVersion;
  }): Promise<ConversationRecord> {
    const id = uuidv4();
    const res = await this.pool.query<ConversationRow>(
      `INSERT INTO conversations (id, user_id, title, prompt_version)
       VALUES ($1, $2, $3, $4)
       RETURNING id, user_id, title, prompt_version, created_at, updated_at`,
      [id, input.userId, input.title, input.promptVersion],
    );
    return mapConversation(res.rows[0]);
  }

  async listByUser(userId: string): Promise<ConversationRecord[]> {
    const res = await this.pool.query<ConversationRow>(
      `SELECT id, user_id, title, prompt_version, created_at, updated_at
       FROM conversations
       WHERE user_id = $1
       ORDER BY updated_at DESC`,
      [userId],
    );
    return res.rows.map(mapConversation);
  }

  async findByIdForUser(
    conversationId: string,
    userId: string,
  ): Promise<ConversationRecord | null> {
    const res = await this.pool.query<ConversationRow>(
      `SELECT id, user_id, title, prompt_version, created_at, updated_at
       FROM conversations
       WHERE id = $1 AND user_id = $2`,
      [conversationId, userId],
    );
    return res.rows[0] ? mapConversation(res.rows[0]) : null;
  }

  async appendMessage(input: {
    id?: string;
    conversationId: string;
    role: 'user' | 'assistant' | 'system';
    content: string;
    toolCalls?: ToolCallLogEntry[] | null;
    structuredOutput?: unknown | null;
    status?: 'completed' | 'partial' | 'failed';
    model?: string | null;
    promptVersion?: string | null;
    promptHash?: string | null;
    promptTokens?: number | null;
    completionTokens?: number | null;
    latencyMs?: number | null;
  }): Promise<MessageRecord> {
    const id = input.id ?? uuidv4();
    const res = await this.pool.query<MessageRow>(
      `INSERT INTO messages (
         id, conversation_id, role, content, tool_calls_json, structured_output_json,
         status, model, prompt_version, prompt_hash, prompt_tokens, completion_tokens, latency_ms
       )
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12, $13)
       RETURNING id, conversation_id, role, content, tool_calls_json, structured_output_json,
                 status, model, prompt_version, prompt_hash, prompt_tokens, completion_tokens,
                 latency_ms, created_at`,
      [
        id,
        input.conversationId,
        input.role,
        input.content,
        input.toolCalls ? JSON.stringify(input.toolCalls) : null,
        input.structuredOutput ? JSON.stringify(input.structuredOutput) : null,
        input.status ?? 'completed',
        input.model ?? null,
        input.promptVersion ?? null,
        input.promptHash ?? null,
        input.promptTokens ?? null,
        input.completionTokens ?? null,
        input.latencyMs ?? null,
      ],
    );

    await this.pool.query(
      `UPDATE conversations SET updated_at = NOW() WHERE id = $1`,
      [input.conversationId],
    );

    return mapMessage(res.rows[0]);
  }

  async listMessages(conversationId: string): Promise<MessageRecord[]> {
    const res = await this.pool.query<MessageRow>(
      `SELECT id, conversation_id, role, content, tool_calls_json, structured_output_json,
              status, model, prompt_version, prompt_hash, prompt_tokens, completion_tokens,
              latency_ms, created_at
       FROM messages
       WHERE conversation_id = $1
       ORDER BY created_at ASC`,
      [conversationId],
    );
    return res.rows.map(mapMessage);
  }

  async findMessageWithOwner(
    messageId: string,
  ): Promise<{ message: MessageRecord; ownerUserId: string } | null> {
    const res = await this.pool.query<MessageRow & { owner_user_id: string }>(
      `SELECT m.id, m.conversation_id, m.role, m.content, m.tool_calls_json,
              m.structured_output_json, m.status, m.model, m.prompt_version, m.prompt_hash,
              m.prompt_tokens, m.completion_tokens, m.latency_ms, m.created_at,
              c.user_id AS owner_user_id
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.id = $1`,
      [messageId],
    );
    if (!res.rows[0]) return null;
    const row = res.rows[0];
    return {
      message: mapMessage(row),
      ownerUserId: row.owner_user_id,
    };
  }
}
