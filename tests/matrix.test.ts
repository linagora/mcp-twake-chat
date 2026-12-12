/**
 * MatrixChat from one start to the next (#43): the sync it keeps in its store, against a fake homeserver, with the
 * real SDK and Rust crypto. indexeddbshim holds one store per process (loadSdk in src/matrix.ts): the tests of this
 * file share the store and the homeserver, and each compares a start with the one before it.
 */
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { MatrixChat } from '../src/matrix.js';
import { StaticTokenProvider } from '../src/token.js';
import { startFakeHomeserver, type FakeHomeserver } from './fake-homeserver.js';

const USER = '@alice:example.com';
const DEVICE = 'DEVICEONE';
const home = mkdtempSync(join(tmpdir(), 'chat-matrix-'));
const config = loadConfig({
  HOME: home,
  MATRIX_USER_ID: USER,
  MATRIX_ACCESS_TOKEN: 'token',
  MATRIX_DEVICE_ID: DEVICE,
  MATRIX_E2EE_RECOVERY: 'off',
  MATRIX_SEARCH_INDEX: 'off',
  MATRIX_STORE_DIR: join(home, 'store'),
});

let homeserver: FakeHomeserver;
beforeAll(async () => {
  homeserver = await startFakeHomeserver(USER, { '!team:example.com': 'Team', '!news:example.com': 'News' });
});
afterAll(() => homeserver.close());

const start = () => MatrixChat.open({ config, endpoints: { homeserverUrl: homeserver.url }, tokens: new StaticTokenProvider('token', DEVICE), log: () => {} });

describe('MatrixChat, from one start to the next', () => {
  it('resumes the sync where the previous start stopped, and knows its rooms', { timeout: 60_000 }, async () => {
    const first = await start();
    const stoppedAt = homeserver.token();
    await first.close();
    // SECURITY.md: the sync store is private, as the crypto store (Windows files have no POSIX mode)
    if (process.platform !== 'win32') expect(statSync(join(config.storeDir, 'D_matrix-js-sdk^13amcp-twake-chat.sqlite')).mode & 0o777).toBe(0o600);

    const before = homeserver.syncs.length;
    const second = await start();
    try {
      // the first /sync of this start, once sent
      await vi.waitFor(() => expect(homeserver.syncs[before]).toBeDefined());
      expect(homeserver.syncs[before].since).toBe(stoppedAt);
      expect(second.rooms().map((room) => room.name)).toContain('Team');
    } finally {
      await second.close();
    }
  });

  it('answers once it has caught up with what happened while it was stopped', { timeout: 60_000 }, async () => {
    const first = await start();
    await first.close();
    homeserver.rename('!news:example.com', 'News, renamed while stopped');

    const second = await start();
    try {
      expect(second.rooms().find((room) => room.id === '!news:example.com')?.name).toBe('News, renamed while stopped');
    } finally {
      await second.close();
    }
  });

  it('keeps the last sync it received when it closes, not only its first', { timeout: 60_000 }, async () => {
    const first = await start();
    homeserver.rename('!news:example.com', 'News, renamed while started');
    const latest = homeserver.token();
    // its next long poll starts from that token: it has taken in that sync
    await vi.waitFor(() => expect(homeserver.syncs.at(-1)?.since).toBe(latest));
    await first.close();

    const before = homeserver.syncs.length;
    const second = await start();
    try {
      expect(homeserver.syncs[before].since).toBe(latest);
    } finally {
      await second.close();
    }
  });

  it('lists who is in a room now, not who was in it when an earlier start asked', { timeout: 60_000 }, async () => {
    homeserver.setMembers('!team:example.com', [USER, '@bob:example.com']);
    const first = await start();
    expect((await first.members('!team:example.com', 50)).map((member) => member.userId).sort()).toEqual(['@alice:example.com', '@bob:example.com']);
    await first.close();
    // Bob left and Carol joined while it was stopped, without posting: the sync that resumes does not say so
    homeserver.setMembers('!team:example.com', [USER, '@carol:example.com']);

    const second = await start();
    try {
      expect((await second.members('!team:example.com', 50)).map((member) => member.userId).sort()).toEqual(['@alice:example.com', '@carol:example.com']);
    } finally {
      await second.close();
    }
  });
});
