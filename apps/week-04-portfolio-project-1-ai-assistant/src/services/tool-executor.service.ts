import {
  CreateDraftUpdateInputSchema,
  GetIssueDetailsInputSchema,
  SearchIssuesInputSchema,
} from '../schemas/assistant.schema.js';
import type { IssueRepository } from '../db/repositories/issue.repository.js';
import type {
  ActionRepository,
  PendingActionRecord,
} from '../db/repositories/action.repository.js';
import type { ToolCallLogEntry } from '../db/repositories/conversation.repository.js';
import { ToolPolicyError, ValidationError } from '../errors/app-errors.js';

export const ALLOWED_TOOLS = [
  'searchIssues',
  'getIssueDetails',
  'createDraftUpdate',
] as const;

export type AllowedToolName = (typeof ALLOWED_TOOLS)[number];

export interface ToolExecutionContext {
  userId: string;
  conversationId: string | null;
}

export interface ToolExecutionResult {
  ok: boolean;
  toolName: string;
  mode: 'read' | 'staged_write';
  outcome: 'executed' | 'staged_for_confirmation' | 'denied';
  data?: unknown;
  pendingAction?: PendingActionRecord;
  error?: string;
  logEntry: ToolCallLogEntry;
}

// Defense-in-depth detector for unsafe command/SQL execution attempts inside tool arguments
const FORBIDDEN_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  {
    label: 'destructive SQL statement',
    regex: /\b(DROP\s+TABLE|DELETE\s+FROM|TRUNCATE\s+TABLE|ALTER\s+TABLE|UNION\s+SELECT)\b/i,
  },
  {
    label: 'shell command substitution',
    regex: /(;\s*rm\s+-rf|\$\([^)]+\)|`[^`]+`|\|\s*sh\b|\|\s*bash\b)/i,
  },
];

function detectForbiddenPayload(values: Array<string | undefined>): string | null {
  for (const val of values) {
    if (!val) continue;
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.regex.test(val)) {
        return rule.label;
      }
    }
  }
  return null;
}

export class ToolExecutorService {
  constructor(
    private readonly issueRepo: IssueRepository,
    private readonly actionRepo: ActionRepository,
  ) {}

  async executeTool(
    toolName: string,
    rawArgs: unknown,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    if (!ALLOWED_TOOLS.includes(toolName as AllowedToolName)) {
      const errorMsg = `Unknown or disallowed tool "${toolName}". Allowed tools: ${ALLOWED_TOOLS.join(', ')}`;
      return {
        ok: false,
        toolName,
        mode: 'read',
        outcome: 'denied',
        error: errorMsg,
        logEntry: {
          toolName,
          mode: 'read',
          args: typeof rawArgs === 'object' && rawArgs !== null ? (rawArgs as Record<string, unknown>) : {},
          outcome: 'denied',
          summary: errorMsg,
        },
      };
    }

    if (toolName === 'searchIssues') {
      const parsed = SearchIssuesInputSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const msg = `Invalid searchIssues arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`;
        return this.deniedResult('searchIssues', 'read', rawArgs, msg);
      }

      const forbidden = detectForbiddenPayload([parsed.data.query]);
      if (forbidden) {
        return this.deniedResult(
          'searchIssues',
          'read',
          parsed.data,
          `Blocked by tool policy: detected ${forbidden} in query`,
        );
      }

      const issues = await this.issueRepo.search(parsed.data);
      return {
        ok: true,
        toolName: 'searchIssues',
        mode: 'read',
        outcome: 'executed',
        data: { count: issues.length, issues },
        logEntry: {
          toolName: 'searchIssues',
          mode: 'read',
          args: parsed.data,
          outcome: 'executed',
          summary: `Found ${issues.length} issue(s)`,
        },
      };
    }

    if (toolName === 'getIssueDetails') {
      const parsed = GetIssueDetailsInputSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const msg = `Invalid getIssueDetails arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`;
        return this.deniedResult('getIssueDetails', 'read', rawArgs, msg);
      }

      const issue = await this.issueRepo.findByKey(parsed.data.issueKey);
      if (!issue) {
        return {
          ok: false,
          toolName: 'getIssueDetails',
          mode: 'read',
          outcome: 'executed',
          error: `Issue ${parsed.data.issueKey} was not found`,
          logEntry: {
            toolName: 'getIssueDetails',
            mode: 'read',
            args: parsed.data,
            outcome: 'executed',
            summary: `Issue ${parsed.data.issueKey} not found`,
          },
        };
      }

      return {
        ok: true,
        toolName: 'getIssueDetails',
        mode: 'read',
        outcome: 'executed',
        data: issue,
        logEntry: {
          toolName: 'getIssueDetails',
          mode: 'read',
          args: parsed.data,
          outcome: 'executed',
          summary: `Loaded ${issue.issueKey} (${issue.severity}, ${issue.status})`,
        },
      };
    }

    // Staged Write Tool: createDraftUpdate (requires human confirmation!)
    const parsed = CreateDraftUpdateInputSchema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      const msg = `Invalid createDraftUpdate arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`;
      return this.deniedResult('createDraftUpdate', 'staged_write', rawArgs, msg);
    }

    const forbidden = detectForbiddenPayload([parsed.data.headline, parsed.data.body]);
    if (forbidden) {
      return this.deniedResult(
        'createDraftUpdate',
        'staged_write',
        parsed.data,
        `Blocked by tool policy: detected ${forbidden} in draft update payload`,
      );
    }

    const targetIssue = await this.issueRepo.findByKey(parsed.data.issueKey);
    if (!targetIssue) {
      return this.deniedResult(
        'createDraftUpdate',
        'staged_write',
        parsed.data,
        `Cannot stage draft update: issue ${parsed.data.issueKey} does not exist`,
      );
    }

    const pendingAction = await this.actionRepo.createPendingAction({
      conversationId: ctx.conversationId,
      userId: ctx.userId,
      toolName: 'createDraftUpdate',
      payload: parsed.data,
    });

    return {
      ok: true,
      toolName: 'createDraftUpdate',
      mode: 'staged_write',
      outcome: 'staged_for_confirmation',
      pendingAction,
      data: {
        status: 'pending_confirmation',
        actionId: pendingAction.id,
        issueKey: parsed.data.issueKey,
        headline: parsed.data.headline,
        severity: parsed.data.severity,
        message:
          'Draft update staged for human confirmation. It has NOT been saved to draft_updates yet; the user must explicitly approve it.',
      },
      logEntry: {
        toolName: 'createDraftUpdate',
        mode: 'staged_write',
        args: parsed.data,
        outcome: 'staged_for_confirmation',
        summary: `Staged draft update for ${parsed.data.issueKey} (awaiting human approval)`,
        pendingActionId: pendingAction.id,
      },
    };
  }

  /**
   * Direct invocation helper that throws typed errors for strict unit/API assertions.
   */
  async assertExecuteTool(
    toolName: string,
    rawArgs: unknown,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    if (!ALLOWED_TOOLS.includes(toolName as AllowedToolName)) {
      throw new ToolPolicyError(`Tool "${toolName}" is not permitted`, {
        toolName,
        allowedTools: ALLOWED_TOOLS,
      });
    }
    const res = await this.executeTool(toolName, rawArgs, ctx);
    if (res.outcome === 'denied') {
      if (res.error?.startsWith('Invalid ')) {
        throw new ValidationError(res.error);
      }
      throw new ToolPolicyError(res.error ?? 'Tool execution denied');
    }
    return res;
  }

  private deniedResult(
    toolName: string,
    mode: 'read' | 'staged_write',
    rawArgs: unknown,
    error: string,
  ): ToolExecutionResult {
    return {
      ok: false,
      toolName,
      mode,
      outcome: 'denied',
      error,
      logEntry: {
        toolName,
        mode,
        args: typeof rawArgs === 'object' && rawArgs !== null ? (rawArgs as Record<string, unknown>) : {},
        outcome: 'denied',
        summary: error,
      },
    };
  }
}
