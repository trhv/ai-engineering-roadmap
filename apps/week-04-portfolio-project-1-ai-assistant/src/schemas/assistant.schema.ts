import { z } from 'zod';

export const PromptVersionSchema = z.enum(['v1.0.0', 'v1.1.0']);
export const SeveritySchema = z.enum(['P0', 'P1', 'P2', 'P3']);
export const IssueCategorySchema = z.enum([
  'bug',
  'incident',
  'feature',
  'tech_debt',
  'security',
]);
export const IssueStatusSchema = z.enum([
  'open',
  'investigating',
  'mitigated',
  'resolved',
]);

// --- Structured Output Schema for Issue Triage Workflow ---
export const ActionItemSchema = z.object({
  title: z.string().trim().min(3).max(160),
  ownerRole: z.string().trim().min(2).max(80),
  priority: z.enum(['high', 'medium', 'low']),
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'dueDate must be YYYY-MM-DD or null')
    .nullable(),
  rationale: z.string().trim().min(3).max(300),
});

export const DraftStatusUpdateSchema = z.object({
  headline: z.string().trim().min(5).max(160),
  impact: z.string().trim().min(3).max(400),
  currentStatus: z.string().trim().min(3).max(300),
  nextSteps: z.array(z.string().trim().min(3).max(200)).min(1).max(5),
  eta: z.string().trim().min(2).max(120),
});

export const IssueTriageSchema = z.object({
  summary: z.string().trim().min(10).max(600),
  severity: SeveritySchema,
  category: IssueCategorySchema,
  affectedServices: z.array(z.string().trim().min(1).max(80)).max(8),
  actionItems: z.array(ActionItemSchema).min(1).max(6),
  draftStatusUpdate: DraftStatusUpdateSchema,
  confidence: z.enum(['high', 'medium', 'low']),
  ambiguities: z.array(z.string().trim().min(2).max(240)).max(6),
});

export type IssueTriageOutput = z.infer<typeof IssueTriageSchema>;

// --- Tool Input Schemas (Narrow Trust Boundary) ---
export const IssueKeySchema = z
  .string()
  .trim()
  .regex(/^ENG-\d{1,6}$/, 'Issue key must match ENG-<digits> (e.g. ENG-101)');

export const SearchIssuesInputSchema = z
  .object({
    query: z.string().trim().max(120).optional(),
    severity: SeveritySchema.optional(),
    status: IssueStatusSchema.optional(),
    limit: z.number().int().min(1).max(20).default(10),
  })
  .strict();

export const GetIssueDetailsInputSchema = z
  .object({
    issueKey: IssueKeySchema,
  })
  .strict();

export const CreateDraftUpdateInputSchema = z
  .object({
    issueKey: IssueKeySchema,
    headline: z.string().trim().min(5).max(180),
    body: z.string().trim().min(15).max(2500),
    severity: SeveritySchema,
  })
  .strict();

export type SearchIssuesInput = z.infer<typeof SearchIssuesInputSchema>;
export type GetIssueDetailsInput = z.infer<typeof GetIssueDetailsInputSchema>;
export type CreateDraftUpdateInput = z.infer<typeof CreateDraftUpdateInputSchema>;

// --- HTTP Request Schemas ---
export const CreateConversationRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    promptVersion: PromptVersionSchema.optional(),
  })
  .strict();

export const StreamMessageRequestSchema = z
  .object({
    content: z
      .string()
      .trim()
      .min(1, 'Message content cannot be empty')
      .max(6000, 'Message content cannot exceed 6000 characters'),
    promptVersion: PromptVersionSchema.optional(),
  })
  .strict();

export const TriageIssueRequestSchema = z
  .object({
    issueText: z
      .string()
      .trim()
      .min(10, 'issueText must be at least 10 characters')
      .max(8000, 'issueText cannot exceed 8000 characters'),
    promptVersion: PromptVersionSchema.optional(),
    conversationId: z.string().uuid().optional(),
  })
  .strict();

export const ConfirmActionRequestSchema = z
  .object({
    decision: z.enum(['approve', 'reject']),
    reason: z.string().trim().max(400).optional(),
  })
  .strict();

export const MessageFeedbackRequestSchema = z
  .object({
    rating: z.enum(['helpful', 'not_helpful']),
    comment: z.string().trim().max(500).optional(),
  })
  .strict();

export const UuidParamSchema = z.string().uuid('Invalid UUID identifier');
