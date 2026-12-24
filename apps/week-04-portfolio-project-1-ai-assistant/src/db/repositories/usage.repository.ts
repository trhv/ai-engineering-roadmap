import { v4 as uuidv4 } from 'uuid';
import type { Pool } from 'pg';

export interface UsageLogInput {
  requestId: string;
  userId: string;
  conversationId?: string | null;
  workflowType: 'chat' | 'triage';
  model: string;
  promptName: string;
  promptVersion: string;
  promptHash: string;
  promptTokens: number | null;
  completionTokens: number | null;
  latencyMs: number;
  status: 'completed' | 'cancelled' | 'failed';
  errorCode?: string | null;
}

export interface PromptVersionStats {
  promptVersion: string;
  requests: number;
  completedRequests: number;
  failedRequests: number;
  cancelledRequests: number;
  promptTokens: number;
  completionTokens: number;
  avgLatencyMs: number;
  helpfulCount: number;
  notHelpfulCount: number;
  helpfulRate: number | null;
}

export interface UsageAnalyticsSummary {
  totals: {
    requests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    avgLatencyMs: number;
    helpfulCount: number;
    notHelpfulCount: number;
    pendingActionsCount: number;
    approvedDraftsCount: number;
  };
  byPromptVersion: PromptVersionStats[];
}

export class UsageRepository {
  constructor(private readonly pool: Pool) {}

  async record(input: UsageLogInput): Promise<void> {
    await this.pool.query(
      `INSERT INTO usage_logs (
         id, request_id, user_id, conversation_id, workflow_type, model,
         prompt_name, prompt_version, prompt_hash, prompt_tokens, completion_tokens,
         latency_ms, status, error_code
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        uuidv4(),
        input.requestId,
        input.userId,
        input.conversationId ?? null,
        input.workflowType,
        input.model,
        input.promptName,
        input.promptVersion,
        input.promptHash,
        input.promptTokens,
        input.completionTokens,
        Math.max(0, Math.round(input.latencyMs)),
        input.status,
        input.errorCode ?? null,
      ],
    );
  }

  async getAnalyticsForUser(userId: string): Promise<UsageAnalyticsSummary> {
    const [usageRes, feedbackRes, actionRes, draftRes] = await Promise.all([
      this.pool.query<{
        prompt_version: string;
        requests: string;
        completed_requests: string;
        failed_requests: string;
        cancelled_requests: string;
        prompt_tokens: string;
        completion_tokens: string;
        avg_latency_ms: string;
      }>(
        `SELECT
           prompt_version,
           COUNT(*)::text AS requests,
           COUNT(*) FILTER (WHERE status = 'completed')::text AS completed_requests,
           COUNT(*) FILTER (WHERE status = 'failed')::text AS failed_requests,
           COUNT(*) FILTER (WHERE status = 'cancelled')::text AS cancelled_requests,
           COALESCE(SUM(prompt_tokens), 0)::text AS prompt_tokens,
           COALESCE(SUM(completion_tokens), 0)::text AS completion_tokens,
           COALESCE(ROUND(AVG(latency_ms)), 0)::text AS avg_latency_ms
         FROM usage_logs
         WHERE user_id = $1
         GROUP BY prompt_version
         ORDER BY prompt_version DESC`,
        [userId],
      ),
      this.pool.query<{
        prompt_version: string;
        helpful_count: string;
        not_helpful_count: string;
      }>(
        `SELECT
           COALESCE(m.prompt_version, 'unknown') AS prompt_version,
           COUNT(*) FILTER (WHERE f.rating = 'helpful')::text AS helpful_count,
           COUNT(*) FILTER (WHERE f.rating = 'not_helpful')::text AS not_helpful_count
         FROM message_feedback f
         JOIN messages m ON m.id = f.message_id
         WHERE f.user_id = $1
         GROUP BY COALESCE(m.prompt_version, 'unknown')`,
        [userId],
      ),
      this.pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM pending_actions WHERE user_id = $1 AND status = 'pending_confirmation'`,
        [userId],
      ),
      this.pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM draft_updates WHERE user_id = $1`,
        [userId],
      ),
    ]);

    const feedbackByVersion = new Map<string, { helpful: number; notHelpful: number }>();
    for (const row of feedbackRes.rows) {
      feedbackByVersion.set(row.prompt_version, {
        helpful: Number(row.helpful_count),
        notHelpful: Number(row.not_helpful_count),
      });
    }

    const byPromptVersion: PromptVersionStats[] = usageRes.rows.map((row) => {
      const fb = feedbackByVersion.get(row.prompt_version) ?? {
        helpful: 0,
        notHelpful: 0,
      };
      const fbTotal = fb.helpful + fb.notHelpful;
      return {
        promptVersion: row.prompt_version,
        requests: Number(row.requests),
        completedRequests: Number(row.completed_requests),
        failedRequests: Number(row.failed_requests),
        cancelledRequests: Number(row.cancelled_requests),
        promptTokens: Number(row.prompt_tokens),
        completionTokens: Number(row.completion_tokens),
        avgLatencyMs: Number(row.avg_latency_ms),
        helpfulCount: fb.helpful,
        notHelpfulCount: fb.notHelpful,
        helpfulRate: fbTotal > 0 ? Number((fb.helpful / fbTotal).toFixed(3)) : null,
      };
    });

    const totalRequests = byPromptVersion.reduce((sum, r) => sum + r.requests, 0);
    const totalPromptTokens = byPromptVersion.reduce((sum, r) => sum + r.promptTokens, 0);
    const totalCompletionTokens = byPromptVersion.reduce(
      (sum, r) => sum + r.completionTokens,
      0,
    );
    const weightedLatencySum = byPromptVersion.reduce(
      (sum, r) => sum + r.avgLatencyMs * r.requests,
      0,
    );
    const totalHelpful = Array.from(feedbackByVersion.values()).reduce(
      (sum, v) => sum + v.helpful,
      0,
    );
    const totalNotHelpful = Array.from(feedbackByVersion.values()).reduce(
      (sum, v) => sum + v.notHelpful,
      0,
    );

    return {
      totals: {
        requests: totalRequests,
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        totalTokens: totalPromptTokens + totalCompletionTokens,
        avgLatencyMs:
          totalRequests > 0 ? Math.round(weightedLatencySum / totalRequests) : 0,
        helpfulCount: totalHelpful,
        notHelpfulCount: totalNotHelpful,
        pendingActionsCount: Number(actionRes.rows[0]?.cnt ?? 0),
        approvedDraftsCount: Number(draftRes.rows[0]?.cnt ?? 0),
      },
      byPromptVersion,
    };
  }
}
