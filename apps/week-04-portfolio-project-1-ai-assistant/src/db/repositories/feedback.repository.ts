import { v4 as uuidv4 } from 'uuid';
import type { Pool } from 'pg';

export interface FeedbackRecord {
  id: string;
  messageId: string;
  userId: string;
  rating: 'helpful' | 'not_helpful';
  comment: string | null;
  createdAt: string;
}

interface FeedbackRow {
  id: string;
  message_id: string;
  user_id: string;
  rating: 'helpful' | 'not_helpful';
  comment: string | null;
  created_at: Date;
}

function mapFeedback(row: FeedbackRow): FeedbackRecord {
  return {
    id: row.id,
    messageId: row.message_id,
    userId: row.user_id,
    rating: row.rating,
    comment: row.comment,
    createdAt: row.created_at.toISOString(),
  };
}

export class FeedbackRepository {
  constructor(private readonly pool: Pool) {}

  async upsert(input: {
    messageId: string;
    userId: string;
    rating: 'helpful' | 'not_helpful';
    comment?: string;
  }): Promise<FeedbackRecord> {
    const id = uuidv4();
    const res = await this.pool.query<FeedbackRow>(
      `INSERT INTO message_feedback (id, message_id, user_id, rating, comment)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (message_id, user_id)
       DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, created_at = NOW()
       RETURNING id, message_id, user_id, rating, comment, created_at`,
      [id, input.messageId, input.userId, input.rating, input.comment ?? null],
    );
    return mapFeedback(res.rows[0]);
  }

  async listByConversationForUser(
    conversationId: string,
    userId: string,
  ): Promise<FeedbackRecord[]> {
    const res = await this.pool.query<FeedbackRow>(
      `SELECT f.id, f.message_id, f.user_id, f.rating, f.comment, f.created_at
       FROM message_feedback f
       JOIN messages m ON m.id = f.message_id
       WHERE m.conversation_id = $1 AND f.user_id = $2`,
      [conversationId, userId],
    );
    return res.rows.map(mapFeedback);
  }
}
