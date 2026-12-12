/**
 * MatrixChat when its sync store cannot be read (#43): the store is a cache of the homeserver, so the server starts
 * anyway, with a full sync, and the next start makes a new store. Each start runs in a process of its own, on the built
 * server, as the server's starts do: indexeddbshim keeps a store it opened, even broken, until its process exits (one
 * store per process, loadSdk in src/matrix.ts), and Windows does not remove a file a process holds open, so the start
 * that cannot read the store may leave its removal to the next one.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFakeHomeserver, type FakeHomeserver } from './fake-homeserver.js';

const USER = '@alice:example.com';
const DEVICE = 'DEVICEONE';
const home = mkdtempSync(join(tmpdir(), 'chat-unreadable-'));
const storeDir = join(home, 'store');
/** the SQLite file indexeddbshim gives the sync store (database `matrix-js-sdk:mcp-twake-chat`) */
const syncStoreFile = join(storeDir, 'D_matrix-js-sdk^13amcp-twake-chat.sqlite');
const env = {
  HOME: home,
  MATRIX_USER_ID: USER,
  MATRIX_ACCESS_TOKEN: 'token',
  MATRIX_DEVICE_ID: DEVICE,
  MATRIX_E2EE_RECOVERY: 'off',
  MATRIX_SEARCH_INDEX: 'off',
  MATRIX_STORE_DIR: storeDir,
};
// the built modules: each start runs plain node
const built = (file: string) => new URL(`../build/${file}`, import.meta.url);

let homeserver: FakeHomeserver;
beforeAll(async () => {
  homeserver = await startFakeHomeserver(USER, { '!team:example.com': 'Team' });
});
afterAll(() => homeserver.close());

/** a start and its close, in a process of its own as the server's: the rooms it knew, and its warnings about its sync store */
async function start(): Promise<{ rooms: string[]; warnings: string[] }> {
  const script = `
    const { loadConfig } = await import(${JSON.stringify(built('config.js').href)});
    const { MatrixChat } = await import(${JSON.stringify(built('matrix.js').href)});
    const { StaticTokenProvider } = await import(${JSON.stringify(built('token.js').href)});
    const warnings = [];
    const chat = await MatrixChat.open({
      config: loadConfig(${JSON.stringify(env)}),
      endpoints: { homeserverUrl: ${JSON.stringify(homeserver.url)} },
      tokens: new StaticTokenProvider('token', ${JSON.stringify(DEVICE)}),
      log: (level, msg) => { if (level === 'warn') warnings.push(msg); },
    });
    const rooms = chat.rooms().map((room) => room.name);
    await chat.close();
    process.stdout.write('\\nstart ' + JSON.stringify({ rooms, warnings }) + '\\n'); // on its own line: the SDK logs there too
    process.exit(0);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (err += chunk));
  const code = await new Promise((resolve) => child.on('close', resolve));
  expect(code, err).toBe(0);
  const line = out.split('\n').find((l) => l.startsWith('start '));
  const result = JSON.parse(line?.slice('start '.length) ?? 'null') as { rooms: string[]; warnings: string[] };
  return { rooms: result.rooms, warnings: result.warnings.filter((w) => w.includes('sync store')) };
}

describe.skipIf(!existsSync(fileURLToPath(built('matrix.js'))))('MatrixChat when its sync store cannot be read', () => {
  it('starts with a full sync, and names the store it cannot read', { timeout: 60_000 }, async () => {
    // a store that worked, until its file could no longer be read
    expect((await start()).warnings).toEqual([]);
    writeFileSync(syncStoreFile, 'not a database, as after a disk failure');

    const first = homeserver.syncs.length;
    const { rooms, warnings } = await start();
    expect(homeserver.syncs[first].since).toBeUndefined();
    expect(rooms).toContain('Team');
    expect(warnings[0]).toContain(syncStoreFile);
  });

  it('makes a new store at the next start, which the start after resumes', { timeout: 60_000 }, async () => {
    const next = homeserver.syncs.length;
    expect((await start()).warnings).toEqual([]);
    expect(homeserver.syncs[next].since).toBeUndefined();
    expect(existsSync(syncStoreFile)).toBe(true);

    const stoppedAt = homeserver.token();
    const after = homeserver.syncs.length;
    expect((await start()).warnings).toEqual([]);
    expect(homeserver.syncs[after].since).toBe(stoppedAt);
  });
});
