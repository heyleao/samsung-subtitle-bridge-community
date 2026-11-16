import type { IncomingMessage, ServerResponse } from 'node:http';

export interface SubtitleResponseOptions {
  wait: () => Promise<string | null>;
  /** Counts a completed GET handed to the local socket, not client playback. */
  onDownload?: () => void;
  heartbeatMs?: number;
  maxWaitMs?: number;
}

export type SubtitleResponseResult = 'sent' | 'not-found' | 'failed' | 'timed-out' | 'closed';

const headers = {
  'Content-Type': 'application/x-subrip; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store, no-transform',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Cache-Control, Pragma, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
};

/** Call only after the route's authorization/method checks and before writing headers. */
export function sendSubtitleResponse(
  request: Pick<IncomingMessage, 'method'>,
  response: ServerResponse,
  options: SubtitleResponseOptions,
): Promise<SubtitleResponseResult> {
  const heartbeatMs = options.heartbeatMs ?? 10_000;
  const maxWaitMs = options.maxWaitMs ?? 315_000;
  for (const value of [heartbeatMs, maxWaitMs]) {
    if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
      throw new RangeError('Invalid subtitle response timing');
    }
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    throw new TypeError('Subtitle response requires GET or HEAD');
  }
  if (response.headersSent || response.writableEnded) {
    throw new Error('Subtitle response already started');
  }
  if (response.destroyed) return Promise.resolve('closed');

  return new Promise(resolve => {
    let phase: 'waiting' | 'ending' | 'done' = 'waiting';
    let result: SubtitleResponseResult = 'sent';
    let subtitle = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const isGet = request.method === 'GET';

    function stopTimers() {
      clearInterval(heartbeat);
      clearTimeout(deadline);
    }
    function complete(value: SubtitleResponseResult) {
      if (phase === 'done') return;
      phase = 'done';
      stopTimers();
      response.off('close', onClose);
      response.off('error', onError);
      response.off('finish', onFinish);
      resolve(value);
    }
    function onClose() { complete('closed'); }
    function onError() { complete('failed'); response.destroy(); }
    function onFinish() {
      try {
        if (subtitle && isGet && !response.destroyed) options.onDownload?.();
      } finally {
        complete(response.destroyed ? 'closed' : result);
      }
    }
    function fail(value: 'not-found' | 'failed' | 'timed-out') {
      if (phase !== 'waiting') return;
      stopTimers();
      if (response.headersSent) {
        // No terminating chunk: a partial whitespace body must fail arrayBuffer().
        complete(value);
        response.destroy();
        return;
      }
      phase = 'ending';
      result = value;
      const status = value === 'not-found' ? 404 : value === 'timed-out' ? 504 : 503;
      const error = value === 'not-found' ? 'subtitle_not_ready'
        : value === 'timed-out' ? 'subtitle_wait_timeout' : 'temporarily_unavailable';
      const body = JSON.stringify({ error });
      response.writeHead(status, {
        ...headers,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
      });
      response.end(isGet ? body : undefined);
    }

    response.once('close', onClose);
    response.once('error', onError);
    response.once('finish', onFinish);
    deadline = setTimeout(() => fail('timed-out'), maxWaitMs);
    if (isGet) {
      heartbeat = setInterval(() => {
        if (phase !== 'waiting') return;
        if (response.destroyed || response.writableEnded) { onClose(); return; }
        if (response.writableNeedDrain) return;
        try {
          if (!response.headersSent) {
            // Node selects chunked framing; do not advertise an unknown length.
            response.removeHeader('Content-Length');
            response.writeHead(200, { ...headers, 'X-Accel-Buffering': 'no' });
          }
          response.write('\n');
        } catch { onError(); }
      }, heartbeatMs);
    }

    // Keep both handlers attached after close/timeout: never cancel the shared cache job.
    void Promise.resolve().then(options.wait).then(text => {
      if (phase !== 'waiting') return;
      if (response.destroyed || response.writableEnded) { onClose(); return; }
      if (text === null) { fail('not-found'); return; }
      stopTimers();
      if (!response.headersSent) {
        response.writeHead(200, { ...headers, 'Content-Length': Buffer.byteLength(text) });
      }
      phase = 'ending';
      subtitle = true;
      response.end(isGet ? text : undefined);
    }, () => fail('failed')).catch(onError);
  });
}
