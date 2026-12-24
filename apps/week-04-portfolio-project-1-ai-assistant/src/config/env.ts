import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3004),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://postgres:postgres@localhost:5433/week04_assistant'),
  GOOGLE_GENERATIVE_AI_API_KEY: z.string().default(''),
  DEFAULT_MODEL: z.string().min(1).default('gemini-2.5-flash'),
  MAX_CONTEXT_TOKENS: z.coerce.number().int().min(200).max(128000).default(3000),
  MAX_OUTPUT_TOKENS: z.coerce.number().int().min(64).max(8192).default(1024),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  DEFAULT_PROMPT_VERSION: z.enum(['v1.0.0', 'v1.1.0']).default('v1.1.0'),
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    .join('; ');
  throw new Error(`Invalid environment configuration: ${details}`);
}

export const env = parsed.data;
export type AppEnv = typeof env;
