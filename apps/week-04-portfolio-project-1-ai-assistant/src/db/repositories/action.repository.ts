import { v4 as uuidv4 } from 'uuid';
import type { Pool } from 'pg';
import type { CreateDraftUpdateInput } from '../../schemas/assistant.schema.js';
import { ConflictError, NotFoundError } from '../../errors/app-errors.js';

export type PendingActionStatus = 'pending_confirmation' | 'approved' | 'rejected';

export interface PendingActionRecord {
  id: string;
  conversationId: string | null;
  messageId: string | null;
  userId: string;
  toolName: string;
  payload: CreateDraftUpdateInput;
  status: PendingActionStatus;
  decisionReason: string | null;
  result: Record<string, unknown> | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface DraftUpdateRecord {
  id: string;
  issueKey: string;
  pendingActionId: string | null;
  userId: string;
  headline: string;
  body: string;
  severity: 'P0' | 'P1' | 'P2' | 'P3';
  status: 'draft' | 'ready';
  createdAt: string;
}

interface PendingActionRow {
  id: string;
  conversation_id: string | null;
  message_id: string | null;
  user_id: string;
  tool_name: string;
  payload_json: CreateDraftUpdateInput;
  status: PendingActionStatus;
  decision_reason: string | null;
  result_json: Record<string, unknown> | null;
  created_at: Date;
  resolved_at: Date | null;
}

interface DraftUpdateRow {
  id: string;
  issue_key: string;
  pending_action_id: string | null;
  user_id: string;
  headline: string;
  body: string;
  severity: 'P0' | 'P1' | 'P2' | 'P3';
  status: 'draft' | 'ready';
  created_at: Date;
}

function mapAction(row: PendingActionRow): PendingActionRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    userId: row.user_id,
    toolName: row.tool_name,
    payload: row.payload_json,
    status: row.status,
    decisionReason: row.decision_reason,
    result: row.result_json ?? null,
    createdAt: row.created_at.toISOString(),
    resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
  };
}

function mapDraft(row: DraftUpdateRow): DraftUpdateRecord {
  return {
    id: row.id,
    issueKey: row.issue_key,
    pendingActionId: row.pending_action_id,
    userId: row.user_id,
    headline: row.headline,
    body: row.body,
    severity: row.severity,
    status: row.status,
    createdAt: row.created_at.toISOString(),
  };
}

export class ActionRepository {
  constructor(private readonly pool: Pool) {}

  async createPendingAction(input: {
    conversationId: string | null;
    messageId?: string | null;
    userId: string;
    toolName: string;
    payload: CreateDraftUpdateInput;
  }): Promise<PendingActionRecord> {
    const id = uuidv4();
    const res = await this.pool.query<PendingActionRow>(
      `INSERT INTO pending_actions (id, conversation_id, message_id, user_id, tool_name, payload_json, status)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending_confirmation')
       RETURNING id, conversation_id, message_id, user_id, tool_name, payload_json,
                 status, decision_reason, result_json, created_at, resolved_at`,
      [
        id,
        input.conversationId,
        input.messageId ?? null,
        input.userId,
        input.toolName,
        JSON.stringify(input.payload),
      ],
    );
    return mapAction(res.rows[0]);
  }

  async attachMessageId(actionIds: string[], messageId: string): Promise<void> {
    if (actionIds.length === 0) return;
    await this.pool.query(
      `UPDATE pending_actions SET message_id = $1 WHERE id = ANY($2::uuid[])`,
      [messageId, actionIds],
    );
  }

  async listByUser(userId: string): Promise<PendingActionRecord[]> {
    const res = await this.pool.query<PendingActionRow>(
      `SELECT id, conversation_id, message_id, user_id, tool_name, payload_json,
              status, decision_reason, result_json, created_at, resolved_at
       FROM pending_actions
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId],
    );
    return res.rows.map(mapAction);
  }

  async listByConversationForUser(
    conversationId: string,
    userId: string,
  ): Promise<PendingActionRecord[]> {
    const res = await this.pool.query<PendingActionRow>(
      `SELECT id, conversation_id, message_id, user_id, tool_name, payload_json,
              status, decision_reason, result_json, created_at, resolved_at
       FROM pending_actions
       WHERE conversation_id = $1 AND user_id = $2
       ORDER BY created_at ASC`,
      [conversationId, userId],
    );
    return res.rows.map(mapAction);
  }

  async resolvePendingAction(input: {
    actionId: string;
    userId: string;
    decision: 'approve' | 'reject';
    reason?: string;
  }): Promise<{ action: PendingActionRecord; draft?: DraftUpdateRecord }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const existingRes = await client.query<PendingActionRow>(
        `SELECT id, conversation_id, message_id, user_id, tool_name, payload_json,
                status, decision_reason, result_json, created_at, resolved_at
         FROM pending_actions
         WHERE id = $1 AND user_id = $2
         FOR UPDATE`,
        [input.actionId, input.userId],
      );

      if (!existingRes.rows[0]) {
        throw new NotFoundError(`Pending action "${input.actionId}" was not found`);
      }

      const existing = existingRes.rows[0];
      if (existing.status !== 'pending_confirmation') {
        throw new ConflictError(
          `Pending action "${input.actionId}" is already ${existing.status} and cannot be modified again`,
          { currentStatus: existing.status },
        );
      }

      if (input.decision === 'reject') {
        const updatedRes = await client.query<PendingActionRow>(
          `UPDATE pending_actions
           SET status = 'rejected',
               decision_reason = $3,
               result_json = $4::jsonb,
               resolved_at = NOW()
           WHERE id = $1 AND user_id = $2
           RETURNING id, conversation_id, message_id, user_id, tool_name, payload_json,
                     status, decision_reason, result_json, created_at, resolved_at`,
          [
            input.actionId,
            input.userId,
            input.reason ?? 'Rejected by human reviewer',
            JSON.stringify({ executed: false, rejected: true }),
          ],
        );
        await client.query('COMMIT');
        return { action: mapAction(updatedRes.rows[0]) };
      }

      // Approve path: execute the safe write inside the same DB transaction
      const payload = existing.payload_json;
      const draftId = uuidv4();
      const draftRes = await client.query<DraftUpdateRow>(
        `INSERT INTO draft_updates (id, issue_key, pending_action_id, user_id, headline, body, severity, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft')
         RETURNING id, issue_key, pending_action_id, user_id, headline, body, severity, status, created_at`,
        [
          draftId,
          payload.issueKey,
          existing.id,
          input.userId,
          payload.headline,
          payload.body,
          payload.severity,
        ],
      );
      const draft = mapDraft(draftRes.rows[0]);

      const updatedRes = await client.query<PendingActionRow>(
        `UPDATE pending_actions
         SET status = 'approved',
             decision_reason = $3,
             result_json = $4::jsonb,
             resolved_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING id, conversation_id, message_id, user_id, tool_name, payload_json,
                   status, decision_reason, result_json, created_at, resolved_at`,
        [
          input.actionId,
          input.userId,
          input.reason ?? 'Approved by human reviewer',
          JSON.stringify({ executed: true, draftId: draft.id, issueKey: draft.issueKey }),
        ],
      );

      await client.query('COMMIT');
      return { action: mapAction(updatedRes.rows[0]), draft };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listDraftsByUser(userId: string): Promise<DraftUpdateRecord[]> {
    const res = await this.pool.query<DraftUpdateRow>(
      `SELECT id, issue_key, pending_action_id, user_id, headline, body, severity, status, created_at
       FROM draft_updates
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId],
    );
    return res.rows.map(mapDraft);
  }
}
