/** What MatrixChat.received answers, against a fake homeserver, with the real SDK and Rust crypto. */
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
const DM = '!dm:example.com';
const TEAM = '!team:example.com';
const NEWS = '!news:example.com';
const OPS = '!ops:example.com';
const QUIET = '!quiet:example.com';
const DEVICE = 'DEVICEONE';
const minute = (n: number) => 1_800_000_000_000 + n * 60_000;
const home = mkdtempSync(join(tmpdir(), 'chat-received-'));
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
const ids: Record<string, string> = {};
const texts = (r: { messages: { message: { body?: string } }[] }) => r.messages.map((m) => m.message.body);

beforeAll(async () => {
  homeserver = await startFakeHomeserver(ME, { [DM]: 'Bob', [TEAM]: 'Team', [NEWS]: 'News', [OPS]: 'Ops', [QUIET]: 'Quiet' });
  homeserver.setDirect({ [BOB]: [DM] });
  homeserver.post(QUIET, CAROL, 'the oldest', minute(-300));
  homeserver.post(OPS, CAROL, 'an older one', minute(-200));
  homeserver.post(NEWS, CAROL, 'an old one', minute(-100));
  ids.first = homeserver.post(DM, BOB, 'are you there?', minute(1));
  homeserver.post(DM, ME, 'yes', minute(2));
  ids.plan = homeserver.post(TEAM, CAROL, 'the plan is ready', minute(3));
  ids.second = homeserver.post(DM, BOB, 'can we meet at 3?', minute(4));
  chat = await MatrixChat.open({ config, endpoints: { homeserverUrl: homeserver.url }, tokens: new StaticTokenProvider('token', DEVICE), log: () => {} });
}, 60_000);
afterAll(async () => {
  await chat?.close();
  await homeserver.close();
});

describe('received messages', () => {
  it("lists what others sent, newest first, direct messages included, without the user's own", async () => {
    const got = await chat.received({ since: minute(0), limit: 50 });
    expect(texts(got)).toEqual(['can we meet at 3?', 'the plan is ready', 'are you there?']);
    expect(got.messages.map((m) => [m.message.id, m.room.id, m.room.kind])).toEqual([
      [ids.second, DM, 'dm'],
      [ids.plan, TEAM, 'group'],
      [ids.first, DM, 'dm'],
    ]);
    expect(got).toMatchObject({ truncated: false, unreadable: 0 });
  });

  it('keeps to one kind of room, and to the period asked', async () => {
    expect(texts(await chat.received({ since: minute(0), limit: 50, kind: 'dm' }))).toEqual(['can we meet at 3?', 'are you there?']);
    expect(texts(await chat.received({ since: minute(4), limit: 50 }))).toEqual(['can we meet at 3?']);
    expect(texts(await chat.received({ since: minute(-400), limit: 50 }))).toEqual(['can we meet at 3?', 'the plan is ready', 'are you there?', 'an old one', 'an older one', 'the oldest']);
  });

  it('gives the newest when there are more than asked, says so, and leaves alone the rooms that cannot hold any of them', async () => {
    const before = homeserver.reads.length;
    const got = await chat.received({ since: minute(-400), limit: 1 });
    expect(texts(got)).toEqual(['can we meet at 3?']);
    expect(got.truncated).toBe(true);
    // four rooms are read at a time, the most recently active first
    expect(homeserver.reads.slice(before).sort()).toEqual([DM, NEWS, OPS, TEAM]);
  });

  it('leaves out what was deleted, and counts what this device cannot read instead of listing it', { timeout: 20_000 }, async () => {
    const gone = homeserver.post(TEAM, CAROL, 'sent by mistake', minute(5));
    homeserver.redact(TEAM, gone);
    homeserver.post(TEAM, CAROL, { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'AwgAEnACgAkLmt6qF84IK', session_id: 'unknown', sender_key: 'x', device_id: 'Y' }, minute(6));
    await vi.waitFor(() => expect(chat.rooms().find((r) => r.id === TEAM)?.lastActivity).toBe(minute(6)));
    const got = await chat.received({ since: minute(0), limit: 50, kind: 'group' });
    expect(texts(got)).toEqual(['the plan is ready']);
    expect(got.unreadable).toBe(1);
  });

  it('keeps only what the user has not read yet, when asked', { timeout: 20_000 }, async () => {
    const unread = async () => texts(await chat.received({ since: minute(0), limit: 50, kind: 'dm', unreadOnly: true }));
    homeserver.markRead(DM, ids.first);
    await vi.waitFor(async () => expect(await unread()).toEqual(['can we meet at 3?']));
    homeserver.markRead(DM, ids.second);
    await vi.waitFor(async () => expect(await unread()).toEqual([]));
    expect(texts(await chat.received({ since: minute(0), limit: 50, kind: 'dm' }))).toHaveLength(2);
  });

  it('does not take the edit of an older message for a new one', { timeout: 20_000 }, async () => {
    homeserver.markRead(DM, ids.second);
    const edit = { msgtype: 'm.text', body: '* are you here?', 'm.new_content': { msgtype: 'm.text', body: 'are you here?' }, 'm.relates_to': { rel_type: 'm.replace', event_id: ids.first } };
    homeserver.post(DM, BOB, edit, minute(7));
    await vi.waitFor(() => expect(chat.rooms().find((r) => r.id === DM)?.lastActivity).toBe(minute(7)));
    expect(texts(await chat.received({ since: minute(4), limit: 50, kind: 'dm' }))).toEqual(['can we meet at 3?']);
    expect(texts(await chat.received({ since: minute(0), limit: 50, kind: 'dm', unreadOnly: true }))).toEqual([]);
    // sent in the period asked: its new text, at the date it was sent
    const { messages } = await chat.received({ since: minute(0), limit: 50, kind: 'dm' });
    expect(messages.map((m) => [m.message.body, m.message.ts])).toEqual([
      ['can we meet at 3?', minute(4)],
      ['are you here?', minute(1)],
    ]);
  });
});
