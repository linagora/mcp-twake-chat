#!/usr/bin/env node
/**
 * mcp-twake-chat: MCP server for Twake Chat (Matrix), end-to-end encrypted rooms included.
 *
 *   mcp-twake-chat          serve (MCP_TRANSPORT=stdio | http)
 *   mcp-twake-chat check    connect, print identity, encryption and room count, exit
 *
 * Logs go to stderr only (stdout carries JSON-RPC in stdio mode).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BATCH_INSTRUCTIONS } from './batch/index.js';
import { loadConfig } from './config.js';
import { discover } from './discovery.js';
import { MatrixChat, type Log } from './matrix.js';
import { CommandTokenProvider, StaticTokenProvider, type TokenSource } from './token.js';
import { TomClient } from './tom.js';
import { serveHttp } from './shared-mode.js';
import { exitCodeOf } from './store.js';
import { registerTools } from './tools.js';
import { fileURLToPath } from 'node:url';
import { isCliCommand, runCliCommand } from './cli-call/index.js';
import { stopWhenStdinEnds } from './stdin-end.js';
import { VERSION } from './version.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
const threshold = LEVELS[(process.env.LOG_LEVEL as keyof typeof LEVELS) ?? 'info'] ?? LEVELS.info;

const log: Log = (level, msg) => {
  if (LEVELS[level] >= threshold) process.stderr.write(`mcp-twake-chat ${level}: ${msg}\n`);
};

// The Matrix SDK logs through console.*: keep stdout clean and drop its chatter unless debugging.
const toStderr = (level: keyof typeof LEVELS) => (...args: unknown[]) => {
  if (LEVELS[level] >= threshold && level !== 'info') process.stderr.write(`${args.map(String).join(' ')}\n`);
};
console.log = toStderr('debug');
console.info = toStderr('debug');
console.debug = toStderr('debug');
console.warn = toStderr(threshold <= LEVELS.debug ? 'warn' : 'debug');
console.error = toStderr('error');

async function main(): Promise<void> {
  const config = loadConfig();
  const tokens: TokenSource =
    config.auth.method === 'command' ? new CommandTokenProvider(config.auth.command) : new StaticTokenProvider(config.auth.accessToken, config.auth.deviceId);
  const endpoints = await discover(config.userId, { homeserverUrl: config.homeserverUrl, tomUrl: config.tomUrl });
  const tom = endpoints.tomUrl ? new TomClient(endpoints.tomUrl, tokens) : undefined;
  const chat = await MatrixChat.open({ config, endpoints, tokens, tom, log, sdkLogLevel: threshold <= LEVELS.debug ? 'debug' : 'error' });

  let closing = false;
  let stopHttp: (() => Promise<void>) | undefined;
  const shutdown = async (code = 0) => {
    if (closing) return;
    closing = true;
    // first the state file and the port (no client must find a server that is going), then the store
    await stopHttp?.().catch(() => {});
    await chat.close().catch(() => {});
    process.exit(code);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  if (process.argv[2] === 'check') {
    const id = chat.identity();
    const rooms = chat.rooms();
    process.stdout.write(
      `${JSON.stringify(
        { user_id: id.userId, device_id: id.deviceId, homeserver: id.homeserverUrl, tom: endpoints.tomUrl, encryption: await chat.encryption(), rooms: rooms.length, encrypted_rooms: rooms.filter((r) => r.encrypted).length },
        null,
        2,
      )}\n`,
    );
    return shutdown();
  }

  const newServer = () => {
    const server = new McpServer(
      { name: 'mcp-twake-chat', version: VERSION },
      // no list to approve when the client makes the approvals
      config.approval.mode === 'client' ? {} : { instructions: BATCH_INSTRUCTIONS },
    );
    registerTools(server, chat, tom, { timeZone: config.timeZone, downloadDir: config.downloadDir, uploadDir: config.uploadDir, maxFileBytes: config.maxFileBytes, sendScope: config.sendScope, approval: config.approval });
    return server;
  };

  if (config.transport.kind === 'stdio') {
    await newServer().connect(new StdioServerTransport());
    stopWhenStdinEnds(process.stdin, () => void shutdown());
    log('info', `${VERSION} ready on stdio`);
    return;
  }

  // Sessions: an approval prompt sent during a tool call must reach the same server instance.
  // The shared mode (MCP_HTTP_STATE_FILE) publishes the server once it listens, and stops on its route or once idle.
  const served = await serveHttp(newServer, {
    ...config.transport,
    version: VERSION,
    identity: () => chat.identity(),
    onStop: () => void shutdown(),
    log,
  });
  stopHttp = served.close;
}

const cliArgs = process.argv.slice(2);
if (isCliCommand(cliArgs)) {
  // `call`, `tools` and `allow-unattended`: the server's tools from the command line.
  // exitCode, not exit(): what was written on a piped stdout is flushed first
  process.exitCode = await runCliCommand(cliArgs, { entry: fileURLToPath(import.meta.url) });
} else {
  main().catch((e) => {
    process.stderr.write(`mcp-twake-chat: ${(e as Error).message}\n`);
    // 75: the store is held by another process (another start won, or a server runs): a client then joins it
    process.exit(exitCodeOf(e));
  });
}
