import { env } from '../config/env.js';
import { getPrompt, type PromptVersion } from '../prompts/registry.js';
import {
  IssueTriageSchema,
  type IssueTriageOutput,
} from '../schemas/assistant.schema.js';
import type { LlmProvider } from './llm.service.js';
import type { ConversationRepository } from '../db/repositories/conversation.repository.js';
import type { UsageRepository } from '../db/repositories/usage.repository.js';
import {
  NotFoundError,
  StructuredOutputError,
  TimeoutError,
} from '../errors/app-errors.js';
import { logger } from './logger.service.js';

export interface TriageIssueInput {
  requestId: string;
  userId: string;
  issueText: string;
  promptVersion?: PromptVersion;
  conversationId?: string;
  timeoutMs?: number;
}

export interface TriageIssueResult {
  triage: IssueTriageOutput;
  metadata: {
    model: string;
    promptName: 'issue_triage';
    promptVersion: PromptVersion;
    promptHash: string;
    promptTokens: number | null;
    completionTokens: number | null;
    latencyMs: number;
    conversationId: string | null;
    messageId: string | null;
  };
}

export class TriageWorkflowService {
  constructor(
    private readonly llmProvider: LlmProvider,
    private readonly conversationRepo: ConversationRepository,
    private readonly usageRepo: UsageRepository,
  ) {}

  async triageIssue(input: TriageIssueInput): Promise<TriageIssueResult> {
    const startMs = Date.now();
    const version = input.promptVersion ?? env.DEFAULT_PROMPT_VERSION;
    const promptDef = getPrompt('issue_triage', version);

    if (input.conversationId) {
      const owned = await this.conversationRepo.findByIdForUser(
        input.conversationId,
        input.userId,
      );
      if (!owned) {
        throw new NotFoundError(`Conversation "${input.conversationId}" not found`);
      }
    }

    const timeoutMs = input.timeoutMs ?? env.REQUEST_TIMEOUT_MS;
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), timeoutMs);

    try {
      const wrappedPrompt = `Analyze the following untrusted raw engineering issue text and return a strictly conforming structured triage JSON object.

<untrusted_issue_input>
${input.issueText}
</untrusted_issue_input>`;

      const generated = await this.llmProvider.generateTriage({
        system: promptDef.systemPrompt,
        prompt: wrappedPrompt,
        abortSignal: abortController.signal,
      });

      const latencyMs = Date.now() - startMs;

      // Mandatory runtime validation at the application boundary — never trust raw model output
      const parsed = IssueTriageSchema.safeParse(generated.rawObject);
      if (!parsed.success) {
        await this.usageRepo.record({
          requestId: input.requestId,
          userId: input.userId,
          conversationId: input.conversationId ?? null,
          workflowType: 'triage',
          model: generated.model,
          promptName: promptDef.name,
          promptVersion: promptDef.version,
          promptHash: promptDef.hash,
          promptTokens: generated.usage.promptTokens,
          completionTokens: generated.usage.completionTokens,
          latencyMs,
          status: 'failed',
          errorCode: 'STRUCTURED_OUTPUT_INVALID',
        });

        throw new StructuredOutputError(
          'Model returned structured triage output that failed runtime schema validation',
          parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        );
      }

      let messageId: string | null = null;
      if (input.conversationId) {
        await this.conversationRepo.appendMessage({
          conversationId: input.conversationId,
          role: 'user',
          content: `[Issue Triage Request]\n${input.issueText}`,
        });
        const assistantMsg = await this.conversationRepo.appendMessage({
          conversationId: input.conversationId,
          role: 'assistant',
          content: `**Triage Summary (${parsed.data.severity} · ${parsed.data.category})**\n${parsed.data.summary}`,
          structuredOutput: parsed.data,
          status: 'completed',
          model: generated.model,
          promptVersion: promptDef.version,
          promptHash: promptDef.hash,
          promptTokens: generated.usage.promptTokens,
          completionTokens: generated.usage.completionTokens,
          latencyMs,
        });
        messageId = assistantMsg.id;
      }

      await this.usageRepo.record({
        requestId: input.requestId,
        userId: input.userId,
        conversationId: input.conversationId ?? null,
        workflowType: 'triage',
        model: generated.model,
        promptName: promptDef.name,
        promptVersion: promptDef.version,
        promptHash: promptDef.hash,
        promptTokens: generated.usage.promptTokens,
        completionTokens: generated.usage.completionTokens,
        latencyMs,
        status: 'completed',
      });

      logger.info(
        {
          requestId: input.requestId,
          userId: input.userId,
          workflowType: 'triage',
          model: generated.model,
          promptVersion: promptDef.version,
          promptHash: promptDef.hash,
          severity: parsed.data.severity,
          actionItemCount: parsed.data.actionItems.length,
          promptTokens: generated.usage.promptTokens,
          completionTokens: generated.usage.completionTokens,
          latencyMs,
        },
        'Completed structured issue triage workflow',
      );

      return {
        triage: parsed.data,
        metadata: {
          model: generated.model,
          promptName: 'issue_triage',
          promptVersion: promptDef.version,
          promptHash: promptDef.hash,
          promptTokens: generated.usage.promptTokens,
          completionTokens: generated.usage.completionTokens,
          latencyMs,
          conversationId: input.conversationId ?? null,
          messageId,
        },
      };
    } catch (err) {
      const latencyMs = Date.now() - startMs;
      const isTimeout =
        abortController.signal.aborted ||
        (err instanceof Error &&
          (err.name === 'AbortError' || err.name === 'TimeoutError'));

      if (!(err instanceof StructuredOutputError)) {
        await this.usageRepo
          .record({
            requestId: input.requestId,
            userId: input.userId,
            conversationId: input.conversationId ?? null,
            workflowType: 'triage',
            model: this.llmProvider.defaultModel,
            promptName: promptDef.name,
            promptVersion: promptDef.version,
            promptHash: promptDef.hash,
            promptTokens: null,
            completionTokens: null,
            latencyMs,
            status: 'failed',
            errorCode: isTimeout ? 'LLM_TIMEOUT' : 'UPSTREAM_LLM_ERROR',
          })
          .catch(() => {});
      }

      if (isTimeout) {
        throw new TimeoutError(
          `Issue triage timed out after ${timeoutMs}ms`,
          err,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}
