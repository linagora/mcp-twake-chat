import { readFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';

export type AuthConfig =
  | { method: 'command'; command: string }
  | { method: 'token'; accessToken: string; deviceId: string };

export type RecoveryConfig = { mode: 'tom' } | { mode: 'key'; keyFile: string } | { mode: 'off' };

export type TransportConfig =
  | { kind: 'stdio' }
  | { kind: 'http'; host: string; port: number; socket?: string; tokenFile?: string; stateFile?: string; exitWhenIdleMs?: number };

/** sun_path holds 104 bytes on macOS and 108 on Linux, its final NUL included: a socket path stays under both */
export const MAX_SOCKET_PATH = 100;

export interface Config {
  /** Matrix user id, e.g. @alice:example.com */
  userId: string;
  /** Client-Server API base URL; discovered from .well-known when absent */
  homeserverUrl?: string;
  /** ToM server (Twake identity server: directory, profiles, recovery vault); discovered when absent */
  tomUrl?: string;
  auth: AuthConfig;
  recovery: RecoveryConfig;
  /** Private directory holding the encrypted crypto store (0700) */
  storeDir: string;
  /** 32-byte key (base64) encrypting the crypto store; created on first start */
  storeKeyFile: string;
  /** Name of the private room where drafts are posted */
  draftsRoomName: string;
  /** Default directory for download_attachment */
  downloadDir: string;
  /** The only folder send_file may read from (default: downloadDir) */
  uploadDir: string;
  /** The largest file get_attachment_file gives */
  maxFileBytes: number;
  /** Where write tools may act: everywhere, or direct messages only */
  sendScope: 'all' | 'dm';
  /** Prior approval of every write: elicit = the server asks the user (MCP elicitation); client = the MCP client confirms. */
  approval: { mode: 'elicit' | 'client'; language: 'en' | 'fr'; timeoutMs: number };
  /** Local full-text index of readable messages (encrypted rooms included) */
  search: { enabled: boolean; file: string; backfillDays: number };
  transport: TransportConfig;
  timeZone: string;
  timeoutMs: number;
}

const USER_ID = /^@[^:\s]+:[^\s]+$/;

export function serverNameOf(userId: string): string {
  return userId.slice(userId.indexOf(':') + 1);
}

/** `KEY=VALUE` lines; `#` comments and blank lines ignored; the value may contain `=`. */
export function parseCredentialsFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i > 0) out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

function httpsUrl(name: string, raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error(`${name} must use HTTPS (only localhost may use HTTP)`);
  }
  return url.href.replace(/\/+$/, '');
}

export function loadConfig(input: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Config {
  let env = input;
  if (env.MATRIX_CREDENTIALS_FILE) {
    env = { ...parseCredentialsFile(readFileSync(env.MATRIX_CREDENTIALS_FILE, 'utf8')), ...env };
  }
  const home = env.HOME ?? '/';
  const expand = (p: string) => (p.startsWith('~/') ? join(home, p.slice(2)) : p);

  const userId = env.MATRIX_USER_ID ?? '';
  if (!USER_ID.test(userId)) throw new Error('MATRIX_USER_ID is required, e.g. @alice:example.com');

  let auth: AuthConfig;
  if (env.MATRIX_TOKEN_COMMAND) {
    auth = { method: 'command', command: env.MATRIX_TOKEN_COMMAND };
  } else if (env.MATRIX_ACCESS_TOKEN) {
    if (!env.MATRIX_DEVICE_ID) throw new Error('MATRIX_DEVICE_ID is required with MATRIX_ACCESS_TOKEN (the device owning the token)');
    auth = { method: 'token', accessToken: env.MATRIX_ACCESS_TOKEN, deviceId: env.MATRIX_DEVICE_ID };
  } else {
    throw new Error('Set MATRIX_TOKEN_COMMAND (recommended) or MATRIX_ACCESS_TOKEN + MATRIX_DEVICE_ID');
  }

  const mode = env.MATRIX_E2EE_RECOVERY ?? 'tom';
  let recovery: RecoveryConfig;
  if (mode === 'tom' || mode === 'off') recovery = { mode };
  else if (mode === 'key') {
    if (!env.MATRIX_RECOVERY_KEY_FILE) throw new Error('MATRIX_RECOVERY_KEY_FILE is required with MATRIX_E2EE_RECOVERY=key');
    recovery = { mode, keyFile: expand(env.MATRIX_RECOVERY_KEY_FILE) };
  } else throw new Error('MATRIX_E2EE_RECOVERY must be tom, key or off');

  let transport: TransportConfig = { kind: 'stdio' };
  if ((env.MCP_TRANSPORT ?? 'stdio') === 'http') {
    const port = Number(env.MCP_HTTP_PORT ?? 3995);
    // 0: the system picks a free port (the shared mode of mcp-twake-ai: no port to reserve, nothing to race for)
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('MCP_HTTP_PORT must be a TCP port, or 0');
    transport = { kind: 'http', host: env.MCP_HTTP_HOST ?? '127.0.0.1', port };
    if (env.MCP_HTTP_TOKEN_FILE) transport.tokenFile = expand(env.MCP_HTTP_TOKEN_FILE);
    if (env.MCP_HTTP_STATE_FILE) transport.stateFile = expand(env.MCP_HTTP_STATE_FILE);
    if (env.MCP_HTTP_EXIT_WHEN_IDLE_MS !== undefined) {
      const ms = Number(env.MCP_HTTP_EXIT_WHEN_IDLE_MS);
      if (!Number.isInteger(ms) || ms <= 0) throw new Error('MCP_HTTP_EXIT_WHEN_IDLE_MS must be a positive number of milliseconds');
      transport.exitWhenIdleMs = ms;
    }
    // the shared mode on Linux and macOS: a socket in the agent's private folder, which nobody else can reach nor take
    if (env.MCP_HTTP_SOCKET !== undefined) {
      if (platform === 'win32') throw new Error('MCP_HTTP_SOCKET is not supported on Windows: use MCP_HTTP_PORT');
      if (!transport.stateFile) throw new Error('MCP_HTTP_SOCKET needs MCP_HTTP_STATE_FILE (the shared mode)');
      const socket = expand(env.MCP_HTTP_SOCKET);
      if (!isAbsolute(socket)) throw new Error('MCP_HTTP_SOCKET must be an absolute path');
      if (Buffer.byteLength(socket) > MAX_SOCKET_PATH) throw new Error(`MCP_HTTP_SOCKET must be at most ${MAX_SOCKET_PATH} bytes long`);
      transport.socket = socket;
    }
  }

  const storeDir = expand(env.MATRIX_STORE_DIR ?? join(env.XDG_DATA_HOME ?? join(home, '.local/share'), 'mcp-twake-chat'));
  return {
    userId,
    homeserverUrl: httpsUrl('MATRIX_HOMESERVER_URL', env.MATRIX_HOMESERVER_URL),
    tomUrl: httpsUrl('TOM_URL', env.TOM_URL),
    auth,
    recovery,
    storeDir,
    storeKeyFile: expand(env.MATRIX_STORE_KEY_FILE ?? join(storeDir, 'store.key')),
    draftsRoomName: env.MATRIX_DRAFTS_ROOM_NAME ?? 'Drafts',
    downloadDir: expand(env.MATRIX_DOWNLOAD_DIR ?? '~/Downloads/twake-chat'),
    uploadDir: expand(env.MATRIX_UPLOAD_DIR ?? env.MATRIX_DOWNLOAD_DIR ?? '~/Downloads/twake-chat'),
    maxFileBytes: maxFileBytesOf(env),
    search: searchConfig(env, storeDir),
    sendScope: sendScopeOf(env.MATRIX_SEND_SCOPE),
    approval: approvalOf(env),
    transport,
    timeZone: env.USER_TIMEZONE ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    timeoutMs: Number(env.MATRIX_TIMEOUT_MS ?? 30000),
  };
}

function searchConfig(env: NodeJS.ProcessEnv, storeDir: string): Config['search'] {
  const flag = (env.MATRIX_SEARCH_INDEX ?? 'on').toLowerCase();
  if (!['on', 'off', 'true', 'false'].includes(flag)) throw new Error('MATRIX_SEARCH_INDEX must be on or off');
  const days = Number(env.MATRIX_SEARCH_BACKFILL_DAYS ?? 365);
  if (!Number.isInteger(days) || days < 0) throw new Error('MATRIX_SEARCH_BACKFILL_DAYS must be a number of days (0 = only new messages)');
  return { enabled: flag === 'on' || flag === 'true', file: join(storeDir, 'search.db'), backfillDays: days };
}

/** The highest MATRIX_MAX_FILE_MIB */
export const MAX_FILE_MIB = 20;

/** 5 MiB unless the user knows their client takes more: one made with the MCP SDK disconnects on an answer over 10 MiB, base64 included. */
function maxFileBytesOf(env: NodeJS.ProcessEnv): number {
  const mib = Number(env.MATRIX_MAX_FILE_MIB ?? 5);
  if (!Number.isInteger(mib) || mib < 1 || mib > MAX_FILE_MIB) throw new Error(`MATRIX_MAX_FILE_MIB must be a whole number of MiB, from 1 to ${MAX_FILE_MIB}`);
  return mib * 1024 * 1024;
}

function sendScopeOf(v: string | undefined): Config['sendScope'] {
  const scope = (v ?? 'all').toLowerCase();
  if (scope !== 'all' && scope !== 'dm') throw new Error('MATRIX_SEND_SCOPE must be all or dm');
  return scope;
}

function approvalOf(env: NodeJS.ProcessEnv): Config['approval'] {
  const mode = (env.MATRIX_APPROVAL ?? 'elicit').toLowerCase();
  if (mode !== 'elicit' && mode !== 'client') throw new Error('MATRIX_APPROVAL must be elicit or client');
  const timeoutMs = Number(env.MATRIX_APPROVAL_TIMEOUT_MS ?? 600000);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error('MATRIX_APPROVAL_TIMEOUT_MS must be a number of milliseconds');
  return { mode, language: (env.USER_LANGUAGE ?? '').toLowerCase().startsWith('fr') ? 'fr' : 'en', timeoutMs };
}
