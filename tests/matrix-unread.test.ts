/**
 * What is unread when the last message the user read is not loaded, as in a busy room: a sync brings the last 5 events of
 * a room at a first start, the last 10 after an outage. Against a fake homeserver, with the real SDK and Rust crypto; the
 * tests share the store and the homeserver, and the last one starts again from what the others left.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { MatrixChat } from '../src/matrix.js';
import { StaticTokenProvider } from '../src/token.js';
import { startFakeHomeserver, type FakeHomeserver } from './fake-homeserver.js';

const ME = '@alice:example.com';
const BOB = '@bob:example.com';
const CAROL = '@carol:example.com';
const BOB_DM = '!bob:example.com';
const CAROL_DM = '!carol:example.com';
const TEAM = '!team:example.com';
const DEVICE = 'DEVICEONE';
const minute = (n: number) => 1_800_000_000_000 + n * 60_000;
const home = mkdtempSync(join(tmpdir(), 'chat-unread-'));
const config = loadConfig({
  HOME: home,
  MATRIX_USER_ID: ME,
  MATRIX_ACCESS_TOKEN: 'token',
  MATRIX_DEVICE_ID: DEVICE,
  MATRIX_E2EE_RECOVERY: 'off',
  MATRIX_SEARCH_INDEX: 'off',
  MATRIX_STORE_DIR: join(home, 'store'),
});

let homeserver: FakeHomeserver;
let chat: MatrixChat;
const start = () => MatrixChat.open({ config, endpoints: { homeserverUrl: homeserver.url }, tokens: new StaticTokenProvider('token', DEVICE), log: () => {} });
/** `count` messages, a minute apart from `from`, numbered from 1. Returns their ids */
const post = (roomId: string, sender: string, count: number, from: number) => Array.from({ length: count }, (_, i) => homeserver.post(roomId, sender, `message ${i + 1}`, minute(from + i)));
/** the texts of messages `first` to `last` */
const texts = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, i) => `message ${first + i}`);
const received = async (roomId: string) => {
  const { messages } = await chat.received({ since: minute(0), limit: 50, unreadOnly: true });
  return messages.filter((m) => m.room.id === roomId).map((m) => m.message.body);
};
const unread = async (roomId: string) => (await chat.unread(20, 20)).find((u) => u.room.id === roomId)?.messages.map((m) => m.body);

beforeAll(async () => {
  homeserver = await startFakeHomeserver(ME, { [BOB_DM]: 'Bob', [CAROL_DM]: 'Carol', [TEAM]: 'Team' });
  homeserver.markRead(BOB_DM, post(BOB_DM, BOB, 8, 1)[1]);
  // a client that keeps its receipts to itself since the first message
  const fromCarol = post(CAROL_DM, CAROL, 8, 1);
  homeserver.markRead(CAROL_DM, fromCarol[0]);
  homeserver.markRead(CAROL_DM, fromCarol[2], 'm.read.private');
  chat = await start();
}, 60_000);
afterAll(async () => {
  await chat?.close();
  await homeserver.close();
});

describe('unread messages, when the last one read is not loaded', () => {
  it('are those that follow it, at a first start', async () => {
    expect(await received(BOB_DM)).toEqual(texts(3, 8).reverse());
    expect(await unread(BOB_DM)).toEqual(texts(3, 8));
  });

  it('are those that follow a private receipt too, when it is the latest', async () => {
    expect(await received(CAROL_DM)).toEqual(texts(4, 8).reverse());
    expect(await unread(CAROL_DM)).toEqual(texts(4, 8));
  });

  it('are those another device has not read of what was missed during an outage', { timeout: 60_000 }, async () => {
    // the SDK takes a message of the user's for a receipt, and keeps it after the outage
    homeserver.post(TEAM, ME, 'back in an hour', minute(20));
    await vi.waitFor(() => expect(chat.rooms().find((r) => r.id === TEAM)?.lastActivity).toBe(minute(20)));
    await chat.close();
    homeserver.markRead(TEAM, post(TEAM, CAROL, 15, 30)[3]);
    chat = await start();
    expect(await received(TEAM)).toEqual(texts(5, 15).reverse());
    expect(await unread(TEAM)).toEqual(texts(5, 15));
  });
});
