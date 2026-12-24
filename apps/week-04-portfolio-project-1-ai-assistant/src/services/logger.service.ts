import pino from 'pino';
import { env } from '../config/env.js';

export const logger = pino({
  level: env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-api-key"]',
      'req.headers.cookie',
      '*.apiKey',
      '*.GOOGLE_GENERATIVE_AI_API_KEY',
      '*.password',
    ],
    censor: '[REDACTED]',
  },
  base: {
    service: 'engops-ai-assistant',
    env: env.NODE_ENV,
  },
  timestamp: pino.stdTimeFunctions.isoTime,
});
