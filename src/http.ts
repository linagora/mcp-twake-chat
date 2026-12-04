/**
 * Streamable HTTP endpoint with sessions. A session keeps one MCP server per client connection, so a
 * request the server sends to the client in the middle of a tool call (an approval prompt) gets its
 * answer back. Requests without a session (no initialize first) are still served statelessly.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

export interface HttpOptions {
  host: string;
  port: number;
  /** Listen on this Unix socket instead of host:port (the shared mode on Linux and macOS). */
  socket?: string;
  /** Bearer token required on every request, when set. */
  secret?: string;
  /** Sessions idle longer than this are closed (default 6 hours; the client then initializes again). */
  idleMs?: number;
  /**
   * A session that had its event stream (GET) open, has none any more and made no request for this long is closed:
   * its client went without a DELETE (killed, or stopped on Windows). Not set: only idleMs applies.
   */
  orphanMs?: number;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
  /** POST /mcp/shutdown with the token was received (answered 202 first). */
  onShutdown?: () => void;
  /** Calls onIdle once no session has been open for this long (a request without a session does not count). */
  exitWhenIdleMs?: number;
  onIdle?: () => void;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  last: number;
  /** responses open now (an event stream, a tool call waiting for an approval), and whether an event stream ever was */
  streams: number;
  streamed: boolean;
}

const MAX_BODY = 4 * 1024 * 1024;

/**
 * What GET /mcp/proof answers: the server holds the token, said without the token. Loopback is shared by every account
 * of the machine: once a server is gone, anyone can listen on its port, so a client checks the proof before it sends
 * the token to whatever answers there. The proof is bound to where the server listens, its port or its socket path: a
 * program elsewhere that passes the client's nonce on to the real server gets a proof that does not hold for itself.
 */
export function tokenProof(token: string, nonce: string, binding: number | string): string {
  return createHmac('sha256', token).update(`twake-chat-proof:${nonce}:${binding}`).digest('hex');
}
const NONCE = /^[0-9a-f]{32,128}$/i;

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(s ? JSON.parse(s) : undefined);
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function createMcpHttpHandler(newServer: () => McpServer, opts: HttpOptions) {
  const sessions = new Map<string, Session>();
  const idleMs = opts.idleMs ?? 6 * 3600_000;
  // over a socket, clients say Host: localhost (no port): nothing else reaches it
  const allowedHosts = opts.socket ? ['localhost'] : [`${opts.host}:${opts.port}`, `localhost:${opts.port}`, `127.0.0.1:${opts.port}`];
  const authorized = (req: IncomingMessage) => {
    if (!opts.secret) return true;
    const given = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer /, ''));
    const want = Buffer.from(opts.secret);
    return given.length === want.length && timingSafeEqual(given, want);
  };
  const json = (res: ServerResponse, status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

  // since when no session has been open (infinite while one is)
  let emptySince = Date.now();
  const forget = (id: string) => {
    sessions.delete(id);
    if (sessions.size === 0 && emptySince === Number.POSITIVE_INFINITY) emptySince = Date.now();
  };

  const orphanMs = opts.orphanMs;
  const orphaned = (s: Session, now: number) => orphanMs !== undefined && s.streamed && s.streams === 0 && now - s.last > orphanMs;
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) {
      if (now - s.last > idleMs || orphaned(s, now)) {
        forget(id);
        void s.transport.close();
        void s.server.close();
        opts.log?.('debug', `session ${id.slice(0, 8)} closed after ${Math.round(idleMs / 60000)} min idle`);
      }
    }
  }, Math.max(50, Math.min(idleMs, orphanMs ?? Number.POSITIVE_INFINITY, 300_000)));
  sweep.unref();

  let idleCalled = false;
  const exitWhenIdleMs = opts.exitWhenIdleMs;
  const idleTimer =
    exitWhenIdleMs === undefined
      ? undefined
      : setInterval(() => {
          if (idleCalled || sessions.size > 0 || Date.now() - emptySince < exitWhenIdleMs) return;
          idleCalled = true;
          opts.onIdle?.();
        }, Math.min(exitWhenIdleMs, 10_000));
  idleTimer?.unref();
  const hostAllowed = (req: IncomingMessage) => allowedHosts.includes(String(req.headers.host ?? ''));

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!req.url?.startsWith('/mcp')) return void res.writeHead(404).end();
    // DNS rebinding: another name for this address is refused before any route (the transport checks it too)
    if (!hostAllowed(req)) return void json(res, 403, { error: 'forbidden host' });
    const route = (name: string) => req.url === `/mcp/${name}` || req.url!.startsWith(`/mcp/${name}?`);
    const shutdownRoute = route('shutdown');
    // a client proves the server before it sends the token: no token asked here, no Origin (a web page) answered
    if (route('proof')) {
      if (!opts.secret) return void res.writeHead(404).end();
      if (req.headers.origin !== undefined) return void json(res, 403, { error: 'forbidden origin' });
      if (req.method !== 'GET') return void res.writeHead(405, { allow: 'GET' }).end();
      const nonce = new URL(req.url, 'http://localhost').searchParams.get('nonce') ?? '';
      if (!NONCE.test(nonce)) return void json(res, 400, { error: 'nonce: 32 to 128 hexadecimal characters' });
      // the pid: a consistency check against the state file for the client, not a proof of anything
      return void json(res, 200, { proof: tokenProof(opts.secret, nonce, opts.socket ?? opts.port), pid: process.pid });
    }
    // without a token anyone on this machine could stop the server: no such route then
    if (shutdownRoute && !opts.secret) return void res.writeHead(404).end();
    if (!authorized(req)) return void json(res, 401, { error: 'unauthorized' });
    // the shared mode is stopped by its clients with the token, never by a signal (Windows has none to catch)
    if (shutdownRoute) {
      // a web page sends an Origin (a cross-site POST needs no preflight); mcp-twake-ai sends none
      if (req.headers.origin !== undefined) return void json(res, 403, { error: 'forbidden origin' });
      if (req.method !== 'POST') return void res.writeHead(405, { allow: 'POST' }).end();
      res.writeHead(202).end();
      opts.onShutdown?.();
      return;
    }
    const sid = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sid) ? sid[0] : sid;
    try {
      if (sessionId) {
        const s = sessions.get(sessionId);
        if (!s) return void json(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found: initialize again' }, id: null });
        s.last = Date.now();
        if (req.method === 'GET') s.streamed = true;
        s.streams++;
        res.once('close', () => {
          s.streams--;
          s.last = Date.now();
        });
        const body = req.method === 'POST' ? await readJson(req) : undefined;
        await s.transport.handleRequest(req, res, body);
        if (req.method === 'DELETE') forget(sessionId);
        return;
      }
      if (req.method !== 'POST') return void res.writeHead(405, { allow: 'POST' }).end();
      const body = await readJson(req);
      if (isInitializeRequest(body)) {
        const server = newServer();
        const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableDnsRebindingProtection: true,
          allowedHosts,
          onsessioninitialized: (id) => {
            sessions.set(id, { transport, server, last: Date.now(), streams: 0, streamed: false });
            emptySince = Number.POSITIVE_INFINITY;
          },
        });
        transport.onclose = () => {
          if (transport.sessionId && sessions.has(transport.sessionId)) forget(transport.sessionId);
        };
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }
      // Stateless fallback: one server for this request only (no approval prompt can be answered).
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableDnsRebindingProtection: true, allowedHosts });
      const server = newServer();
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      opts.log?.('error', `request failed: ${(e as Error).message}`);
      if (!res.headersSent) json(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: (e as Error).message }, id: null });
    }
  };
  return Object.assign(handler, {
    sessions: () => sessions.size,
    close: async () => {
      clearInterval(sweep);
      if (idleTimer) clearInterval(idleTimer);
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => {});
        await s.server.close().catch(() => {});
      }
      sessions.clear();
    },
  });
}

/** Listens (port 0: the system picks; a socket: that path, 0600), then serves; the allowed hosts are those of where it listens. */
export async function startHttp(
  newServer: () => McpServer,
  opts: HttpOptions,
): Promise<{ url: string; port: number; socket?: string; close(): Promise<void> }> {
  const http = createServer();
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    const listening = () => {
      http.off('error', reject);
      resolve();
    };
    if (opts.socket) {
      // created 0600: bind() happens within listen(), under this umask, so nobody else ever had access to it
      const umask = process.umask(0o077);
      try {
        http.listen(opts.socket, listening);
      } finally {
        process.umask(umask);
      }
    } else http.listen(opts.port, opts.host, listening);
  });
  if (opts.socket) chmodSync(opts.socket, 0o600);
  const port = opts.socket ? 0 : (http.address() as AddressInfo).port;
  const handler = createMcpHttpHandler(newServer, { ...opts, port });
  http.on('request', (req, res) => void handler(req, res));
  return {
    url: opts.socket ? 'http://localhost/mcp' : `http://${opts.host}:${port}/mcp`,
    port,
    ...(opts.socket ? { socket: opts.socket } : {}),
    close: async () => {
      await handler.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

