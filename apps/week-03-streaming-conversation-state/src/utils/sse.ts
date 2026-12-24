import type { Response } from 'express';

export type SseEventName = 'meta' | 'delta' | 'done' | 'cancelled' | 'error';

export function initSseResponse(res: Response): void {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  // Prevent reverse proxies (e.g. nginx) from buffering streamed tokens
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
}

export function writeSseEvent(res: Response, event: SseEventName, data: unknown): boolean {
  if (res.writableEnded || res.destroyed) {
    return false;
  }
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  res.write(payload);
  return true;
}

export function endSseResponse(res: Response): void {
  if (!res.writableEnded && !res.destroyed) {
    res.end();
  }
}
