/**
 * Lightweight Server-Sent Events (SSE) hub for broadcasting revision updates
 * to connected browsers and Capacitor Android clients.
 */
export function createEventHub({ heartbeatMs = 25_000 } = {}) {
  const clients = new Set();

  const timer = setInterval(() => {
    for (const client of clients) {
      try {
        client.res.write(': keepalive\n\n');
      } catch {
        clients.delete(client);
      }
    }
  }, heartbeatMs);
  timer.unref?.();

  function subscribe(req, res, { clientId = null, currentRev = 0 } = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const client = { res, clientId };
    clients.add(client);

    res.write(`event: ready\ndata: ${JSON.stringify({ rev: currentRev })}\n\n`);

    const cleanup = () => {
      clients.delete(client);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  function broadcastSync(rev, sourceClientId = null) {
    const payload = `event: sync\ndata: ${JSON.stringify({ rev, sourceClientId })}\n\n`;
    for (const client of clients) {
      try {
        client.res.write(payload);
      } catch {
        clients.delete(client);
      }
    }
  }

  function closeAll() {
    clearInterval(timer);
    for (const client of clients) {
      try {
        client.res.end();
      } catch {
        // Ignore
      }
    }
    clients.clear();
  }

  return {
    subscribe,
    broadcastSync,
    closeAll,
    get clientCount() {
      return clients.size;
    },
  };
}
