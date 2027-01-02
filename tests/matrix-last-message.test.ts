/** What MatrixChat.rooms says of the last message of a room, against a fake homeserver, with the real SDK and Rust crypto. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { MatrixChat } from '../src/matrix.js';
import { StaticTokenProvider } from '../src/token.js';
import { startFakeHomeserver, type FakeHomeserver } from './fake-homeserver.js';

const ME = '@alice:example.com';
const BOB = '@bob:example.com';
const LIKED = '!liked:example.com';
const EDITED = '!edited:example.com';
const SEALED = '!sealed:example.com';
const POPULAR = '!popular:example.com';
const DEVICE = 'DEVICEONE';
const minute = (n: number) => 1_800_000_000_000 + n * 60_000;
const home = mkdtempSync(join(tmpdir(), 'chat-last-message-'));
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

beforeAll(async () => {
  homeserver = await startFakeHomeserver(ME, { [LIKED]: 'Liked', [EDITED]: 'Edited', [SEALED]: 'Sealed', [POPULAR]: 'Popular' });
  const like = (roomId: string, eventId: string, n: number) => homeserver.post(roomId, BOB, { 'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key: '👍' } }, minute(n));
  like(LIKED, homeserver.post(LIKED, BOB, 'the plan is ready', minute(1)), 9);
  const typo = homeserver.post(EDITED, BOB, 'the plan is reday', minute(2));
  homeserver.post(EDITED, BOB, { msgtype: 'm.text', body: '* the plan is ready', 'm.new_content': { msgtype: 'm.text', body: 'the plan is ready' }, 'm.relates_to': { rel_type: 'm.replace', event_id: typo } }, minute(8));
  homeserver.post(SEALED, BOB, { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'AwgAEnACgAkLmt6qF84IK', session_id: 'unknown', sender_key: 'x', device_id: 'Y' }, minute(3));
  const praised = homeserver.post(POPULAR, BOB, 'we won', minute(4));
  for (const n of [11, 12, 13, 14, 15, 16]) like(POPULAR, praised, n);
  chat = await MatrixChat.open({ config, endpoints: { homeserverUrl: homeserver.url }, tokens: new StaticTokenProvider('token', DEVICE), log: () => {} });
}, 60_000);
afterAll(async () => {
  await chat?.close();
  await homeserver.close();
});

describe('the last message of a room', () => {
  const room = (id: string) => chat.rooms().find((r) => r.id === id);

  it('is not the reaction that came after it', () => {
    expect(room(LIKED)).toMatchObject({ lastActivity: minute(9), lastMessage: minute(1) });
  });

  it('is not the edit of it', () => {
    expect(room(EDITED)).toMatchObject({ lastActivity: minute(8), lastMessage: minute(2) });
  });

  it('may be one this device cannot decrypt', () => {
    expect(room(SEALED)).toMatchObject({ lastMessage: minute(3) });
  });

  it('is older than the events of a first sync, when none of them is a message', () => {
    // the last five events
    expect(room(POPULAR)).toMatchObject({ lastActivity: minute(16), noMessageSince: minute(12) });
    expect(room(POPULAR)).not.toHaveProperty('lastMessage');
  });
});
