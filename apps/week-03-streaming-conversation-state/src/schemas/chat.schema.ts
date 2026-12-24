import { z } from 'zod';

export const DEFAULT_SYSTEM_PROMPT =
  'You are a concise, technically accurate AI engineering assistant. Answer directly, respect previously established constraints and facts from the conversation, and admit uncertainty rather than fabricating details.';

export const ContextPolicySchema = z.enum(['truncate', 'summarize', 'retrieve']);
export type ContextPolicy = z.infer<typeof ContextPolicySchema>;

export const UserIdSchema = z
  .string()
  .trim()
  .min(1, 'X-User-Id must not be empty')
  .max(64, 'X-User-Id must be at most 64 characters')
  .regex(/^[a-zA-Z0-9._-]+$/, 'X-User-Id may only contain letters, digits, ., _, -');

export const IdempotencyKeySchema = z
  .string()
  .trim()
  .min(1, 'Idempotency-Key must not be empty')
  .max(128, 'Idempotency-Key must be at most 128 characters')
  .regex(
    /^[a-zA-Z0-9._:-]+$/,
    'Idempotency-Key may only contain letters, digits, ., _, :, -',
  );

export const ConversationIdParamSchema = z.object({
  id: z.string().uuid('Conversation id must be a valid UUID'),
});

export const CreateConversationSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  contextPolicy: ContextPolicySchema.default('truncate'),
  systemPrompt: z.string().trim().min(1).max(2000).optional(),
});

export type CreateConversationInput = z.infer<typeof CreateConversationSchema>;

export const SendMessageSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, 'Message content cannot be empty')
    .max(12000, 'Message content must be at most 12,000 characters'),
  contextPolicy: ContextPolicySchema.optional(),
  maxContextTokens: z.coerce.number().int().min(128).max(32000).optional(),
});

export type SendMessageInput = z.infer<typeof SendMessageSchema>;
