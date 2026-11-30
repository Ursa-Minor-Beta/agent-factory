import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config/index.js';
import { isOriginAllowed } from './cors.js';

export interface SseStream {
  send: (event: string, data: unknown, id?: number) => void;
  end: () => void;
}

/**
 * Start an SSE response on the raw socket (CORS headers set manually - the reply is hijacked).
 * Sends a heartbeat comment every 15s: proxies drop a stream that stays silent while the LLM
 * is thinking or the run waits for a human. `onClose` runs once on client disconnect or end().
 */
export function openSse(request: FastifyRequest, reply: FastifyReply, onClose: () => void): SseStream {
  const requestOrigin = request.headers.origin;
  const { allowedOrigins } = config.cors;

  // If allowedOrigins is empty, allow all origins; a disallowed origin gets no CORS headers (fails in browser)
  const allowOrigin = requestOrigin && (allowedOrigins.length === 0 || isOriginAllowed(requestOrigin, allowedOrigins))
    ? requestOrigin
    : undefined;

  const headers: Record<string, string> = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  };
  if (allowOrigin) {
    headers['Access-Control-Allow-Origin'] = allowOrigin;
    headers['Access-Control-Allow-Credentials'] = 'true';
  }

  reply.hijack();
  reply.raw.writeHead(200, headers);

  const heartbeat = setInterval(() => {
    if (reply.raw.writable) reply.raw.write(': ping\n\n');
  }, 15_000);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    onClose();
  };
  // Response 'close' fires on client disconnect (or after a normal end)
  reply.raw.on('close', close);

  return {
    send: (event, data, id) => {
      if (reply.raw.writable) {
        reply.raw.write(`${id !== undefined ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    },
    end: () => {
      close();
      reply.raw.end();
    },
  };
}
