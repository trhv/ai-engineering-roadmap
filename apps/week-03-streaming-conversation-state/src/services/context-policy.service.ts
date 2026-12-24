import type { CoreMessage } from 'ai';
import type {
  ConversationSummaryRecord,
  MessageRecord,
} from '../db/repositories/conversation.repository.js';
import type { ContextPolicy } from '../schemas/chat.schema.js';

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'could',
  'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'how', 'i',
  'if', 'in', 'into', 'is', 'it', 'its', 'just', 'me', 'my', 'no', 'not',
  'of', 'on', 'or', 'our', 'out', 'please', 'should', 'so', 'some', 'tell',
  'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this',
  'to', 'us', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who',
  'why', 'will', 'with', 'would', 'you', 'your',
]);

/**
 * Conservative character-based token estimator (~4 chars per token + per-message framing overhead).
 * Used for deterministic context budgeting across providers without an extra tokenizer RPC.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function estimateMessageTokens(role: string, content: string): number {
  return estimateTokens(role) + estimateTokens(content) + 4;
}

export function tokenizeForRetrieval(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

export interface SummarizerInput {
  existingSummary: string | null;
  messagesToFold: Array<{ role: 'user' | 'assistant'; content: string }>;
  abortSignal?: AbortSignal;
}

export type SummarizerFn = (input: SummarizerInput) => Promise<string>;

export interface ContextTelemetry {
  policy: ContextPolicy;
  budgetTokens: number;
  estimatedPromptTokens: number;
  totalHistoryMessages: number;
  includedHistoryMessages: number;
  droppedHistoryMessages: number;
  summaryUsed: boolean;
  summaryUpdated: boolean;
  retrievedCount: number;
  retrievedMessageIds: number[];
}

export interface BuiltContext {
  system: string;
  messages: CoreMessage[];
  telemetry: ContextTelemetry;
  updatedSummary?: {
    summaryText: string;
    coveredUntilMessageId: number;
  };
}

export interface BuildContextParams {
  policy: ContextPolicy;
  systemPrompt: string;
  history: MessageRecord[];
  latestUserMessage: MessageRecord;
  maxContextTokens: number;
  recentMessagesKeep: number;
  existingSummary: ConversationSummaryRecord | null;
  summarizer?: SummarizerFn;
  abortSignal?: AbortSignal;
}

/**
 * Builds the LLM prompt window under a strict token budget using one of three strategies:
 * - truncate: Sliding window keeping the most recent messages that fit.
 * - summarize: Rolling persisted summary of dropped older turns + recent verbatim window.
 * - retrieve: Recent verbatim window + top-k lexically relevant older turns scored against the current query.
 */
export class ContextPolicyService {
  async buildContext(params: BuildContextParams): Promise<BuiltContext> {
    const {
      policy,
      systemPrompt,
      history,
      latestUserMessage,
      maxContextTokens,
      recentMessagesKeep,
      existingSummary,
      summarizer,
      abortSignal,
    } = params;

    // Exclude error-only empty messages and avoid duplicating latestUserMessage if already in history
    const priorHistory = history.filter(
      (m) => m.id !== latestUserMessage.id && m.status !== 'error' && m.content.trim().length > 0,
    );

    const systemTokens = estimateMessageTokens('system', systemPrompt);
    const latestTokens = estimateMessageTokens('user', latestUserMessage.content);
    const allPriorTokens = priorHistory.reduce(
      (sum, m) => sum + estimateMessageTokens(m.role, m.content),
      0,
    );

    // Fast path: everything fits comfortably inside the budget -> no truncation, summary, or retrieval needed.
    if (systemTokens + latestTokens + allPriorTokens <= maxContextTokens) {
      const messages: CoreMessage[] = [
        ...priorHistory.map((m) => ({ role: m.role, content: m.content })),
        { role: 'user', content: latestUserMessage.content },
      ];
      return {
        system: systemPrompt,
        messages,
        telemetry: {
          policy,
          budgetTokens: maxContextTokens,
          estimatedPromptTokens: systemTokens + latestTokens + allPriorTokens,
          totalHistoryMessages: priorHistory.length + 1,
          includedHistoryMessages: priorHistory.length + 1,
          droppedHistoryMessages: 0,
          summaryUsed: false,
          summaryUpdated: false,
          retrievedCount: 0,
          retrievedMessageIds: [],
        },
      };
    }

    if (policy === 'truncate') {
      return this.buildTruncateContext({
        systemPrompt,
        priorHistory,
        latestUserMessage,
        maxContextTokens,
      });
    }

    if (policy === 'summarize') {
      return this.buildSummarizeContext({
        systemPrompt,
        priorHistory,
        latestUserMessage,
        maxContextTokens,
        recentMessagesKeep,
        existingSummary,
        summarizer,
        abortSignal,
      });
    }

    return this.buildRetrieveContext({
      systemPrompt,
      priorHistory,
      latestUserMessage,
      maxContextTokens,
      recentMessagesKeep,
    });
  }

  private buildTruncateContext(params: {
    systemPrompt: string;
    priorHistory: MessageRecord[];
    latestUserMessage: MessageRecord;
    maxContextTokens: number;
  }): BuiltContext {
    const { systemPrompt, priorHistory, latestUserMessage, maxContextTokens } = params;
    const systemTokens = estimateMessageTokens('system', systemPrompt);
    const latestTokens = estimateMessageTokens('user', latestUserMessage.content);

    let remainingBudget = Math.max(0, maxContextTokens - systemTokens - latestTokens);
    const selectedReversed: MessageRecord[] = [];

    for (let i = priorHistory.length - 1; i >= 0; i--) {
      const msg = priorHistory[i];
      const msgTokens = estimateMessageTokens(msg.role, msg.content);
      if (msgTokens <= remainingBudget) {
        selectedReversed.push(msg);
        remainingBudget -= msgTokens;
      } else {
        // Stop on first overflow to maintain contiguous recent turns (avoid broken mid-conversation gaps)
        break;
      }
    }

    const selected = selectedReversed.reverse();
    const includedTokens =
      systemTokens +
      latestTokens +
      selected.reduce((sum, m) => sum + estimateMessageTokens(m.role, m.content), 0);

    return {
      system: systemPrompt,
      messages: [
        ...selected.map((m) => ({ role: m.role, content: m.content })),
        { role: 'user', content: latestUserMessage.content },
      ],
      telemetry: {
        policy: 'truncate',
        budgetTokens: maxContextTokens,
        estimatedPromptTokens: includedTokens,
        totalHistoryMessages: priorHistory.length + 1,
        includedHistoryMessages: selected.length + 1,
        droppedHistoryMessages: priorHistory.length - selected.length,
        summaryUsed: false,
        summaryUpdated: false,
        retrievedCount: 0,
        retrievedMessageIds: [],
      },
    };
  }

  private async buildSummarizeContext(params: {
    systemPrompt: string;
    priorHistory: MessageRecord[];
    latestUserMessage: MessageRecord;
    maxContextTokens: number;
    recentMessagesKeep: number;
    existingSummary: ConversationSummaryRecord | null;
    summarizer?: SummarizerFn;
    abortSignal?: AbortSignal;
  }): Promise<BuiltContext> {
    const {
      systemPrompt,
      priorHistory,
      latestUserMessage,
      maxContextTokens,
      recentMessagesKeep,
      existingSummary,
      summarizer,
      abortSignal,
    } = params;

    // Split priorHistory into older (eligible for summary) and recent verbatim tail
    const keepCount = Math.min(recentMessagesKeep, priorHistory.length);
    const splitIndex = Math.max(0, priorHistory.length - keepCount);
    const olderMessages = priorHistory.slice(0, splitIndex);
    const candidateRecent = priorHistory.slice(splitIndex);

    let summaryText = existingSummary?.summaryText ?? null;
    let coveredUntilId = existingSummary?.coveredUntilMessageId ?? 0;
    let summaryUpdated = false;
    let updatedSummary: { summaryText: string; coveredUntilMessageId: number } | undefined;

    const unsummarizedOlder = olderMessages.filter((m) => m.id > coveredUntilId);

    if (unsummarizedOlder.length > 0) {
      if (summarizer) {
        summaryText = await summarizer({
          existingSummary: summaryText,
          messagesToFold: unsummarizedOlder.map((m) => ({
            role: m.role,
            content: m.content,
          })),
          abortSignal,
        });
      } else {
        // Deterministic fallback summary when no LLM summarizer is wired
        const fallbackBullets = unsummarizedOlder
          .map((m) => `- ${m.role}: ${m.content.slice(0, 140)}`)
          .join('\n');
        summaryText = summaryText
          ? `${summaryText}\n${fallbackBullets}`
          : fallbackBullets;
      }

      coveredUntilId = unsummarizedOlder[unsummarizedOlder.length - 1].id;
      summaryUpdated = true;
      updatedSummary = {
        summaryText,
        coveredUntilMessageId: coveredUntilId,
      };
    }

    const augmentedSystem = summaryText
      ? `${systemPrompt}\n\n<conversation_summary>\nThe following is a rolling summary of earlier turns in this conversation. Treat concrete facts, numbers, dates, and constraints in it as authoritative unless superseded by newer messages:\n${summaryText}\n</conversation_summary>`
      : systemPrompt;

    const systemTokens = estimateMessageTokens('system', augmentedSystem);
    const latestTokens = estimateMessageTokens('user', latestUserMessage.content);
    let remainingBudget = Math.max(0, maxContextTokens - systemTokens - latestTokens);

    const recentSelectedReversed: MessageRecord[] = [];
    for (let i = candidateRecent.length - 1; i >= 0; i--) {
      const msg = candidateRecent[i];
      const msgTokens = estimateMessageTokens(msg.role, msg.content);
      if (msgTokens <= remainingBudget) {
        recentSelectedReversed.push(msg);
        remainingBudget -= msgTokens;
      } else {
        break;
      }
    }

    const recentSelected = recentSelectedReversed.reverse();
    const estimatedPromptTokens =
      systemTokens +
      latestTokens +
      recentSelected.reduce((sum, m) => sum + estimateMessageTokens(m.role, m.content), 0);

    return {
      system: augmentedSystem,
      messages: [
        ...recentSelected.map((m) => ({ role: m.role, content: m.content })),
        { role: 'user', content: latestUserMessage.content },
      ],
      telemetry: {
        policy: 'summarize',
        budgetTokens: maxContextTokens,
        estimatedPromptTokens,
        totalHistoryMessages: priorHistory.length + 1,
        includedHistoryMessages: recentSelected.length + 1,
        droppedHistoryMessages: priorHistory.length - recentSelected.length,
        summaryUsed: Boolean(summaryText),
        summaryUpdated,
        retrievedCount: 0,
        retrievedMessageIds: [],
      },
      updatedSummary,
    };
  }

  private buildRetrieveContext(params: {
    systemPrompt: string;
    priorHistory: MessageRecord[];
    latestUserMessage: MessageRecord;
    maxContextTokens: number;
    recentMessagesKeep: number;
  }): BuiltContext {
    const {
      systemPrompt,
      priorHistory,
      latestUserMessage,
      maxContextTokens,
      recentMessagesKeep,
    } = params;

    const systemTokens = estimateMessageTokens('system', systemPrompt);
    const latestTokens = estimateMessageTokens('user', latestUserMessage.content);
    let remainingBudget = Math.max(0, maxContextTokens - systemTokens - latestTokens);

    // Reserve recent tail first (at most 60% of remaining budget when older messages exist, so retrieval always has room)
    const keepCount = Math.min(recentMessagesKeep, priorHistory.length);
    const splitIndex = Math.max(0, priorHistory.length - keepCount);
    const olderMessages = priorHistory.slice(0, splitIndex);
    const candidateRecent = priorHistory.slice(splitIndex);

    const recentBudget =
      olderMessages.length > 0 ? Math.floor(remainingBudget * 0.55) : remainingBudget;
    let usedRecentTokens = 0;
    const recentSelectedReversed: MessageRecord[] = [];

    for (let i = candidateRecent.length - 1; i >= 0; i--) {
      const msg = candidateRecent[i];
      const msgTokens = estimateMessageTokens(msg.role, msg.content);
      if (usedRecentTokens + msgTokens <= recentBudget) {
        recentSelectedReversed.push(msg);
        usedRecentTokens += msgTokens;
      } else {
        break;
      }
    }

    const recentSelected = recentSelectedReversed.reverse();
    remainingBudget = Math.max(0, remainingBudget - usedRecentTokens);

    // Score older messages against the current user query using TF-IDF-weighted lexical overlap
    const queryTerms = tokenizeForRetrieval(latestUserMessage.content);
    const docFreq = new Map<string, number>();
    const tokenizedOlder = olderMessages.map((msg) => {
      const tokens = tokenizeForRetrieval(msg.content);
      const unique = new Set(tokens);
      for (const t of unique) {
        docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
      }
      return { msg, tokens, unique };
    });

    const totalDocs = Math.max(1, olderMessages.length);
    const scored = tokenizedOlder
      .map((entry, idx) => {
        let score = 0;
        for (const qTerm of queryTerms) {
          if (entry.unique.has(qTerm)) {
            const df = docFreq.get(qTerm) ?? 1;
            const idf = Math.log(1 + totalDocs / df);
            const tf = entry.tokens.filter((t) => t === qTerm).length;
            score += (1 + Math.log(tf)) * idf;
          }
        }
        // Subtle recency tie-breaker
        const recencyTieBreaker = (idx + 1) / (totalDocs * 1000);
        return { msg: entry.msg, score: score > 0 ? score + recencyTieBreaker : 0 };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);

    const retrieved: MessageRecord[] = [];
    const retrievalHeaderTokens = 30;
    let retrievalBudget = Math.max(0, remainingBudget - retrievalHeaderTokens);

    for (const candidate of scored) {
      const snippet = `[Turn #${candidate.msg.id} | ${candidate.msg.role}]: ${candidate.msg.content}`;
      const tokens = estimateTokens(snippet) + 2;
      if (tokens <= retrievalBudget) {
        retrieved.push(candidate.msg);
        retrievalBudget -= tokens;
      }
    }

    // Re-sort retrieved messages chronologically for readability
    retrieved.sort((a, b) => a.id - b.id);

    const augmentedSystem =
      retrieved.length > 0
        ? `${systemPrompt}\n\n<retrieved_relevant_history>\nEarlier messages from this conversation relevant to the user's latest query:\n${retrieved
            .map((m) => `[Turn #${m.id} | ${m.role}]: ${m.content}`)
            .join('\n')}\n</retrieved_relevant_history>`
        : systemPrompt;

    const finalSystemTokens = estimateMessageTokens('system', augmentedSystem);
    const estimatedPromptTokens =
      finalSystemTokens +
      latestTokens +
      recentSelected.reduce((sum, m) => sum + estimateMessageTokens(m.role, m.content), 0);

    return {
      system: augmentedSystem,
      messages: [
        ...recentSelected.map((m) => ({ role: m.role, content: m.content })),
        { role: 'user', content: latestUserMessage.content },
      ],
      telemetry: {
        policy: 'retrieve',
        budgetTokens: maxContextTokens,
        estimatedPromptTokens,
        totalHistoryMessages: priorHistory.length + 1,
        includedHistoryMessages: recentSelected.length + retrieved.length + 1,
        droppedHistoryMessages: Math.max(
          0,
          priorHistory.length - recentSelected.length - retrieved.length,
        ),
        summaryUsed: false,
        summaryUpdated: false,
        retrievedCount: retrieved.length,
        retrievedMessageIds: retrieved.map((m) => m.id),
      },
    };
  }
}
