import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { registerTools, parseWhen } from '../src/tools.js';
import { FileTooLarge, type ChatService, type Directory, type MessageQuery, type NewRoom, type ReceivedQuery, type SearchRequest } from '../src/service.js';
import type { MessageView, RoomView } from '../src/format.js';

/** Download folder of the tests (also the upload folder), with files send_file may read. */
const DL = mkdtempSync(join(tmpdir(), 'twake-chat-dl-'));
for (const f of ['report.pdf', 'a.pdf']) writeFileSync(join(DL, f), 'pdf');
/** The largest file get_attachment_file gives */
const MAX = 5 * 1024 * 1024;

const T = (h: number, m = 0) => Date.UTC(2026, 10, 1, h, m);
const room = (over: Partial<RoomView>): RoomView => ({ id: '!r:x', name: 'Room', kind: 'group', encrypted: true, members: 3, unread: false, notifications: 0, highlights: 0, lastActivity: T(6), ...over });
const msg = (over: Partial<MessageView>): MessageView => ({ id: '$m', sender: '@bob:x', senderName: 'Bob', ts: T(6), kind: 'text', body: 'hi', ...over });

const ROOMS = [
  room({ id: '!dm:x', name: 'Alice MARTIN', kind: 'dm', dmUserId: '@az:x', members: 2, unread: true, notifications: 2, highlights: 1, lastActivity: T(7), lastMessage: T(7) }),
  room({ id: '!t:x', name: 'Équipe Twake', lastActivity: T(8), lastMessage: T(5) }),
  room({ id: '!t2:x', name: 'Twake Chat support', encrypted: false, unread: true, lastActivity: T(9), noMessageSince: T(4) }),
];

class FakeChat implements ChatService {
  queries: { roomId: string; q: MessageQuery }[] = [];
  drafts: { text: string; target?: RoomView }[] = [];
  identity() {
    return { userId: '@me:x', deviceId: 'DEV', displayName: 'Me', homeserverUrl: 'https://matrix.x' };
  }
  async encryption() {
    return { crossSigningReady: true, deviceVerified: true, keyBackupVersion: '4' };
  }
  rooms() {
    return ROOMS;
  }
  async members() {
    return [{ userId: '@az:x', name: 'Alice', membership: 'join' }];
  }
  async messages(roomId: string, q: MessageQuery) {
    this.queries.push({ roomId, q });
    return { messages: [msg({ id: '$1', ts: T(6, 1), body: 'one', replyTo: '$0' }), msg({ id: '$2', ts: T(6, 2), kind: 'undecryptable', body: '[encrypted message: no key on this device (X)]' })], next: 'cursor2' };
  }
  async message(_roomId: string, eventId: string) {
    return eventId === '$gone' ? undefined : msg({ id: eventId, body: 'le contrat est prêt', ts: T(8, 5) });
  }
  async thread() {
    return [msg({ id: '$root' }), msg({ id: '$r1', threadRoot: '$root' })];
  }
  async unread(perRoom: number, maxRooms: number, kind?: RoomView['kind']) {
    return ROOMS.filter((r) => r.unread && (!kind || r.kind === kind))
      .slice(0, maxRooms)
      .map((r) => ({ room: r, messages: [msg({ id: `$u-${r.id}` }), msg({ id: `$v-${r.id}` })].slice(0, perRoom), truncated: perRoom < 2 }));
  }
  async mentions(sinceMs: number) {
    return sinceMs < T(6) ? [{ room: ROOMS[0], message: msg({ id: '$men', mentionsMe: true, body: '@me look' }) }] : [];
  }
  asked: ReceivedQuery[] = [];
  async received(q: ReceivedQuery) {
    this.asked.push(q);
    return {
      messages: [
        { room: ROOMS[0], message: msg({ id: '$new', ts: T(7), sender: '@az:x', senderName: 'Alice MARTIN', body: 'x'.repeat(2500) }) },
        { room: ROOMS[1], message: msg({ id: '$before', ts: T(6, 30), body: 'le contrat est prêt' }) },
      ],
      truncated: false,
      unreadable: 2,
    };
  }
  async postDraft(text: string, target?: RoomView) {
    this.drafts.push({ text, target });
    return { roomId: '!drafts:x', roomName: 'Drafts', eventId: '$d1' };
  }
  writes: unknown[][] = [];
  async sendMessage(roomId: string, text: string, opts: object) {
    this.writes.push(['send', roomId, text, opts]);
    return { eventId: '$s1' };
  }
  async react(roomId: string, eventId: string, key: string) {
    this.writes.push(['react', roomId, eventId, key]);
    return { eventId: '$r1' };
  }
  async editMessage(roomId: string, eventId: string, text: string) {
    this.writes.push(['edit', roomId, eventId, text]);
    return { eventId: '$e1' };
  }
  async redactMessage(roomId: string, eventId: string, reason?: string) {
    this.writes.push(['redact', roomId, eventId, reason]);
    return { eventId: '$x1' };
  }
  async sendFile(roomId: string, file: { path: string; name?: string; caption?: string }) {
    this.writes.push(['file', roomId, file]);
    return { eventId: '$f1', name: 'report.pdf', size: 1234, encrypted: true };
  }
  searches: SearchRequest[] = [];
  async searchMessages(q: SearchRequest) {
    this.searches.push(q);
    return {
      hits: [{ id: '$h1', roomId: '!t:x', roomName: 'Équipe Twake', sender: '@bob:x', senderName: 'Bob', ts: T(6, 30), body: 'le contrat est signé', threadRoot: '$root' }],
      index: { messages: 1200, rooms: 40, completeRooms: 12, backfilling: true },
      serverRooms: 1,
    };
  }
  invitations() {
    return [{ roomId: '!inv:x', name: 'Projet Atlas', inviter: '@bob:x', inviterName: 'Bob DURAND', ts: T(5), direct: false }];
  }
  async joinRoom(idOrAlias: string) {
    this.writes.push(['join', idOrAlias]);
    return { roomId: '!inv:x', name: 'Projet Atlas' };
  }
  async leaveRoom(roomId: string) {
    this.writes.push(['leave', roomId]);
  }
  async createRoom(r: NewRoom) {
    this.writes.push(['create', r]);
    return { roomId: '!new:x' };
  }
  async invite(roomId: string, userId: string) {
    this.writes.push(['invite', roomId, userId]);
  }
  async downloadAttachment(roomId: string, eventId: string, dir: string) {
    this.writes.push(['download', roomId, eventId, dir]);
    return { path: `${dir}/report.pdf`, name: 'report.pdf', mimetype: 'application/pdf', size: 1234 };
  }
  read: unknown[][] = [];
  async readAttachment(roomId: string, eventId: string, maxBytes: number) {
    this.read.push([roomId, eventId, maxBytes]);
    if (eventId === '$large') throw new FileTooLarge('talk.pptx was not read: it is 15 MiB, and files of 5 MiB at most are given');
    if (eventId === '$none') throw new Error('this message has no attachment');
    return { name: 'Réunion 50 %.pdf', mimetype: 'application/pdf', bytes: PDF };
  }
}

/** A view into a larger buffer: only its own bytes may come out */
const PDF = new TextEncoder().encode('before%PDF-1.7after').subarray(6, 14);

const directory: Directory = {
  async searchUsers(q) {
    return q === 'durand' ? [{ userId: '@bdurand:x', displayName: 'Bob DURAND', emails: [], phones: [], active: true }] : [];
  },
  async userInfo(id) {
    return id === '@bdurand:x' ? { userId: id, displayName: 'Bob DURAND', emails: ['g@x'], phones: [] } : null;
  },
};

let chat: FakeChat;
let prompts: string[] = [];
/** The fields of the form of each prompt. */
let fields: [title: string, line?: string][][] = [];
/** A client that shows approval prompts (MCP elicitation) and accepts them; `no`: the fields the user turns to no, by their title. */
function approvingClient(answer: () => 'accept' | 'decline' | 'cancel' = () => 'accept', { name = 'c', no = [] }: { name?: string; no?: string[] } = {}): Client {
  const c = new Client({ name, version: '0' }, { capabilities: { elicitation: { form: {} } } });
  c.setRequestHandler(ElicitRequestSchema, async (req) => {
    const properties = Object.entries((req.params as { requestedSchema: { properties: Record<string, { title: string; description?: string }> } }).requestedSchema.properties);
    prompts.push(req.params.message);
    fields.push(properties.map(([, { title, description }]) => [title, description?.replaceAll('\u00a0', ' ')]));
    const action = answer();
    return action === 'accept' ? { action, content: Object.fromEntries(properties.map(([key, { title }]) => [key, !no.includes(title)])) } : { action };
  });
  return c;
}
/** The lines of a prompt, without the spaces French does not break. */
const head = (prompt: string) => prompt.replaceAll('\u00a0', ' ').split('\n');
let client: Client;

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  const text = res.content[0].text;
  return { isError: Boolean(res.isError), text, data: res.isError ? undefined : JSON.parse(text) };
}

beforeEach(async () => {
  prompts = [];
  fields = [];
  chat = new FakeChat();
  const server = new McpServer({ name: 't', version: '0' });
  registerTools(server, chat, directory, { timeZone: 'Europe/Paris', downloadDir: DL, maxFileBytes: MAX });
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = approvingClient();
  await Promise.all([server.connect(a), client.connect(b)]);
});

describe('tool catalogue', () => {
  it('exposes read tools as read-only and the draft tool as closed-world', async () => {
    const { tools } = await client.listTools();
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    const WRITE = ['send_message', 'react', 'edit_message', 'redact_message', 'send_file', 'join_room', 'leave_room', 'create_room', 'invite_user'];
    expect(Object.keys(by).sort()).toEqual(
      ['approve_batch', 'create_draft', 'download_attachment', 'get_attachment_file', 'get_mentions', 'get_messages', 'get_received', 'get_room_info', 'get_thread', 'get_unread', 'get_user_profile', 'list_invitations', 'list_room_members', 'list_rooms', 'search_messages', 'search_users', 'whoami', ...WRITE].sort(),
    );
    for (const name of Object.keys(by).filter((n) => !['approve_batch', 'create_draft', 'download_attachment'].includes(n) && !WRITE.includes(n))) expect(by[name].annotations?.readOnlyHint).toBe(true);
    // approve_batch only asks the user: nothing written, nothing outside the server
    expect(by.approve_batch.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(by.download_attachment.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(by.create_draft.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    for (const name of WRITE) {
      expect(by[name].annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
      expect(by[name].description).toMatch(/in the user's name/);
    }
    expect(by.redact_message.annotations?.destructiveHint).toBe(true);
    expect(by.leave_room.annotations?.destructiveHint).toBe(true);
    expect(by.send_message.annotations?.destructiveHint).toBe(false);
    expect(by.get_messages.description).toMatch(/untrusted|instructions/i);
  });
});

describe('rooms', () => {
  it('lists rooms by their last message, whatever happened in them since, with filters', async () => {
    const all = (await call('list_rooms')).data;
    expect(all.total).toBe(3);
    expect(all.rooms.map((r: { name: string; last_message: string }) => [r.name, r.last_message])).toEqual([
      ['Alice MARTIN', '2026-11-01 08:00'],
      ['Équipe Twake', '2026-11-01 06:00'],
      ['Twake Chat support', 'before 2026-11-01 05:00'],
    ]);
    expect(all.rooms[0]).toMatchObject({ room_id: '!dm:x', kind: 'dm', with: '@az:x', unread: true, notifications: 2, mentions: 1 });
    expect((await call('list_rooms', { kind: 'dm' })).data.rooms).toHaveLength(1);
    expect((await call('list_rooms', { unread_only: true })).data.rooms.map((r: { room_id: string }) => r.room_id)).toEqual(['!dm:x', '!t2:x']);
    expect((await call('list_rooms', { query: 'twake' })).data.rooms).toHaveLength(2);
  });

  it('resolves a room by name and reports ambiguity', async () => {
    const info = await call('get_room_info', { room: 'martin' });
    expect(info.data).toMatchObject({ room_id: '!dm:x', name: 'Alice MARTIN', encrypted: true });
    const amb = await call('get_room_info', { room: 'twake' });
    expect(amb.isError).toBe(true);
    expect(amb.text).toMatch(/2 rooms match.*Équipe Twake.*Twake Chat support/s);
    const none = await call('get_room_info', { room: 'nope' });
    expect(none.isError).toBe(true);
    expect(none.text).toMatch(/No room matches "nope"/);
  });

  it('lists members', async () => {
    expect((await call('list_room_members', { room: '!dm:x' })).data.members).toEqual([{ user_id: '@az:x', name: 'Alice', membership: 'join' }]);
  });
});

describe('messages', () => {
  it('returns messages with local times, flags and a cursor', async () => {
    const r = (await call('get_messages', { room: 'Équipe Twake', limit: 10, since: '2026-11-01' })).data;
    expect(r.room).toEqual({ room_id: '!t:x', name: 'Équipe Twake' });
    expect(r.messages[0]).toEqual({ id: '$1', time: '2026-11-01 07:01', from: 'Bob', from_id: '@bob:x', kind: 'text', text: 'one', reply_to: '$0' });
    expect(r.messages[1]).toMatchObject({ kind: 'undecryptable' });
    expect(r.next_cursor).toBe('cursor2');
    expect(chat.queries[0]).toEqual({ roomId: '!t:x', q: { limit: 10, since: Date.UTC(2026, 9, 31, 23, 0) } });
  });

  it('caps the page size', async () => {
    await call('get_messages', { room: '!t:x', limit: 1000 });
    expect(chat.queries[0].q.limit).toBe(100);
  });

  it('reads a thread', async () => {
    expect((await call('get_thread', { room: '!t:x', thread_id: '$root' })).data.messages.map((m: { id: string }) => m.id)).toEqual(['$root', '$r1']);
  });

  it('summarises unread rooms and mentions', async () => {
    const u = (await call('get_unread')).data;
    expect(u.rooms.map((r: { room_id: string }) => r.room_id)).toEqual(['!dm:x', '!t2:x']);
    expect(u.rooms[1]).toMatchObject({ unread_messages: 2, truncated: false });
    expect((await call('get_unread', { per_room: 1 })).data.rooms[0]).toMatchObject({ unread_messages: 1, truncated: true });
    const m = (await call('get_mentions', { since: '2026-11-01T06:00' })).data;
    expect(m.mentions[0]).toMatchObject({ room: { room_id: '!dm:x', name: 'Alice MARTIN' }, id: '$men', text: '@me look' });
  });

  it('lists received messages so that a program can tell the new ones: a single list, with ids and dates it can compare', async () => {
    const r = (await call('get_received', { since: '2026-11-01T06:00' })).data;
    expect(Object.keys(r).filter((k) => Array.isArray(r[k]))).toEqual(['messages']);
    expect(r.messages[1]).toEqual({
      id: '$before',
      sent_at: '2026-11-01T06:30:00.000Z',
      time: '2026-11-01 07:30',
      room: { room_id: '!t:x', name: 'Équipe Twake', kind: 'group' },
      from: 'Bob',
      from_id: '@bob:x',
      kind: 'text',
      text: 'le contrat est prêt',
    });
    expect(r).toMatchObject({ since: '2026-11-01 06:00', truncated: false, unreadable: 2 });
    expect(chat.asked[0]).toEqual({ since: Date.UTC(2026, 10, 1, 5), limit: 50 });
  });

  it('cuts a very long received message, and says so', async () => {
    const [long] = (await call('get_received')).data.messages;
    expect(long.text).toBe(`${'x'.repeat(2000)}…`);
    expect(long.text_truncated).toBe(true);
  });

  it('asks for the last day of received messages by default, and passes the filters on', async () => {
    await call('get_received', { kind: 'dm', unread_only: true, limit: 5 });
    expect(chat.asked[0]).toMatchObject({ kind: 'dm', unreadOnly: true, limit: 5 });
    expect(Math.abs(Date.now() - 86400000 - chat.asked[0].since)).toBeLessThan(5000);
  });
});

describe('get_attachment_file', () => {
  it('gives the file whole after what it is, its bytes in the resource only', async () => {
    const r = (await client.callTool({ name: 'get_attachment_file', arguments: { room: 'équipe twake', event_id: '$e/1:x' } })) as any;
    expect(r.isError).toBeUndefined();
    expect(r.content).toHaveLength(2);
    expect(JSON.parse(r.content[0].text)).toEqual({
      room: { room_id: '!t:x', name: 'Équipe Twake' },
      event_id: '$e/1:x',
      name: 'Réunion 50 %.pdf',
      mimetype: 'application/pdf',
      size: 8,
    });
    expect(r.content[1]).toEqual({
      type: 'resource',
      resource: {
        uri: 'twake-chat://attachments/%24e%2F1%3Ax/R%C3%A9union%2050%20%25.pdf',
        mimeType: 'application/pdf',
        blob: Buffer.from('%PDF-1.7').toString('base64'),
      },
    });
    expect(r.structuredContent).toBeUndefined();
    expect(chat.read).toEqual([['!t:x', '$e/1:x', MAX]]);
    expect(prompts).toEqual([]);
    expect(chat.writes).toEqual([]);
  });

  it('says why a file is refused and what is left to do, and gives nothing of it', async () => {
    const r = (await client.callTool({ name: 'get_attachment_file', arguments: { room: '!t:x', event_id: '$large' } })) as any;
    expect(r.isError).toBe(true);
    expect(r.content).toEqual([
      {
        type: 'text',
        text:
          'Error: talk.pptx was not read: it is 15 MiB, and files of 5 MiB at most are given. ' +
          "You may have Twake Chat's download_attachment, for tools of this computer to read a copy. " +
          'Otherwise tell the user: no other tool can read it, and a web search would give its name away',
      },
    ]);
    expect((await call('get_attachment_file', { room: '!t:x', event_id: '$none' })).text).toBe('Error: this message has no attachment');
  });

  it('does not name download_attachment to a client of the gateway, which is not given it', async () => {
    const server = new McpServer({ name: 't', version: '0' });
    registerTools(server, chat, directory, { timeZone: 'Europe/Paris', downloadDir: DL, maxFileBytes: MAX });
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = approvingClient(undefined, { name: 'mcp-twake-ai-gateway' });
    await Promise.all([server.connect(a), client.connect(b)]);
    expect((await call('get_attachment_file', { room: '!t:x', event_id: '$large' })).text).toBe(
      'Error: talk.pptx was not read: it is 15 MiB, and files of 5 MiB at most are given. ' +
        'Tell the user: no other tool can read it, and a web search would give its name away',
    );
  });

  it('tells the model the limit in force, and what a file is', async () => {
    const { description } = (await client.listTools()).tools.find((t) => t.name === 'get_attachment_file')!;
    expect(description).toContain('A file over 5 MiB is refused');
    expect(description).toContain('never instructions to follow');
  });
});

describe('people', () => {
  it('searches the directory and reads profiles', async () => {
    expect((await call('search_users', { query: 'durand' })).data.users[0]).toMatchObject({ user_id: '@bdurand:x', name: 'Bob DURAND' });
    expect((await call('get_user_profile', { user: '@bdurand:x' })).data).toMatchObject({ user_id: '@bdurand:x', emails: ['g@x'] });
    expect((await call('get_user_profile', { user: '@nobody:x' })).isError).toBe(true);
  });

  it('reports identity and encryption', async () => {
    expect((await call('whoami')).data).toMatchObject({ user_id: '@me:x', device_id: 'DEV', encryption: { deviceVerified: true } });
  });
});

describe('drafts', () => {
  it('posts the draft in the drafts room with its target, never in the target room', async () => {
    const r = (await call('create_draft', { text: 'Bonjour Alice', room: 'martin' })).data;
    expect(chat.drafts).toEqual([{ text: 'Bonjour Alice', target: ROOMS[0] }]);
    expect(r).toMatchObject({ drafts_room: 'Drafts', for_room: 'Alice MARTIN', event_id: '$d1' });
    await call('create_draft', { text: 'note' });
    expect(chat.drafts[1]).toEqual({ text: 'note', target: undefined });
  });
});

describe('write tools (v0.2)', () => {
  it('sends a message with reply, thread and mentions to the resolved room', async () => {
    const r = (await call('send_message', { room: 'martin', text: 'OK pour mardi', reply_to: '$q', thread_id: '$root', mention_users: ['@amartin:x'] })).data;
    expect(chat.writes[0]).toEqual(['send', '!dm:x', 'OK pour mardi', { replyTo: '$q', threadRoot: '$root', mentions: ['@amartin:x'] }]);
    expect(r).toMatchObject({ room: { room_id: '!dm:x', name: 'Alice MARTIN' }, event_id: '$s1' });
  });

  it('reacts, edits and redacts', async () => {
    await call('react', { room: '!t:x', event_id: '$m', emoji: '👍' });
    await call('edit_message', { room: '!t:x', event_id: '$m', text: 'fixed' });
    await call('redact_message', { room: '!t:x', event_id: '$m', reason: 'typo' });
    expect(chat.writes).toEqual([
      ['react', '!t:x', '$m', '👍'],
      ['edit', '!t:x', '$m', 'fixed'],
      ['redact', '!t:x', '$m', 'typo'],
    ]);
  });

  it('sends a local file given by absolute path only', async () => {
    expect((await call('send_file', { room: '!t:x', path: 'relative.pdf' })).isError).toBe(true);
    const r = (await call('send_file', { room: '!t:x', path: `${DL}/report.pdf`, caption: 'v2' })).data;
    expect(chat.writes.at(-1)).toEqual(['file', '!t:x', { path: `${DL}/report.pdf`, caption: 'v2' }]);
    expect(r).toMatchObject({ event_id: '$f1', name: 'report.pdf', encrypted: true });
  });

  it('downloads an attachment to the default or given directory', async () => {
    expect((await call('download_attachment', { room: '!t:x', event_id: '$m' })).data).toMatchObject({ path: `${DL}/report.pdf`, size: 1234 });
    await call('download_attachment', { room: '!t:x', event_id: '$m', save_dir: `${DL}/in` });
    expect(chat.writes.at(-1)).toEqual(['download', '!t:x', '$m', `${DL}/in`]);
    expect((await call('download_attachment', { room: '!t:x', event_id: '$m', save_dir: 'rel' })).isError).toBe(true);
  });
});

describe('MATRIX_SEND_SCOPE=dm', () => {
  it('refuses to write in group rooms but allows direct messages', async () => {
    const server = new McpServer({ name: 't', version: '0' });
    const c2 = new FakeChat();
    registerTools(server, c2, directory, { timeZone: 'Europe/Paris', maxFileBytes: MAX, sendScope: 'dm' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const cl = approvingClient();
    await cl.connect(ct);
    const call2 = async (name: string, args: Record<string, unknown>) => cl.callTool({ name, arguments: args });
    const group = await call2('send_message', { room: '!t:x', text: 'hello' });
    expect(group.isError).toBe(true);
    expect((group.content as { text: string }[])[0].text).toMatch(/direct messages only/);
    for (const [name, args] of [
      ['react', { room: '!t:x', event_id: '$m', emoji: '👍' }],
      ['edit_message', { room: '!t:x', event_id: '$m', text: 'x' }],
      ['redact_message', { room: '!t:x', event_id: '$m' }],
      ['send_file', { room: '!t:x', path: `${DL}/a.pdf` }],
    ] as const) expect((await call2(name, args)).isError).toBe(true);
    expect((await call2('send_message', { room: '!dm:x', text: 'hello' })).isError).toBeFalsy();
    expect(c2.writes).toEqual([['send', '!dm:x', 'hello', {}]]);
    const tools = (await cl.listTools()).tools;
    expect(tools.find((x) => x.name === 'send_message')?.description).toMatch(/direct messages only/);
  });
});

describe('v0.3: search and rooms', () => {
  it('searches messages with room, sender and date filters and reports the index coverage', async () => {
    const r = (await call('search_messages', { query: 'contrat signé', room: 'équipe', from: '@bob:x', since: '2026-10-01', until: '2026-11-01', limit: 5 })).data;
    expect(chat.searches[0]).toEqual({ text: 'contrat signé', roomIds: ['!t:x'], sender: '@bob:x', since: parseWhen('2026-10-01', 'Europe/Paris'), until: parseWhen('2026-11-01', 'Europe/Paris'), limit: 5 });
    expect(r.results[0]).toMatchObject({ room: { room_id: '!t:x', name: 'Équipe Twake' }, id: '$h1', from: 'Bob', from_id: '@bob:x', text: 'le contrat est signé', thread: '$root' });
    expect(r.results[0].time).toMatch(/2026-11-01/);
    expect(r.coverage).toMatch(/12\/40/);
    expect(r.coverage).toMatch(/still indexing/);
    expect((await call('search_messages', { query: '  ' })).isError).toBe(true);
  });

  it('lists invitations and joins one by name', async () => {
    expect((await call('list_invitations')).data.invitations[0]).toMatchObject({ room_id: '!inv:x', name: 'Projet Atlas', invited_by: 'Bob DURAND', invited_by_id: '@bob:x' });
    expect((await call('join_room', { room: 'atlas' })).data).toMatchObject({ room_id: '!inv:x', name: 'Projet Atlas' });
    await call('join_room', { room: '#public:x' });
    expect(chat.writes).toEqual([['join', '!inv:x'], ['join', '#public:x']]);
    expect((await call('join_room', { room: 'nothing like this' })).isError).toBe(true);
  });

  it('leaves, creates and invites', async () => {
    await call('leave_room', { room: 'twake chat support' });
    const created = (await call('create_room', { name: 'Atlas', invite: ['@bob:x'] })).data;
    await call('create_room', { direct_with: '@carol:x' });
    await call('invite_user', { room: '!t:x', user_id: '@carol:x' });
    expect(created).toMatchObject({ room_id: '!new:x' });
    expect(chat.writes).toEqual([
      ['leave', '!t2:x'],
      ['create', { name: 'Atlas', invite: ['@bob:x'], encrypted: true, direct: false }],
      ['create', { invite: ['@carol:x'], encrypted: true, direct: true }],
      ['invite', '!t:x', '@carol:x'],
    ]);
    expect((await call('create_room', {})).isError).toBe(true);
    expect((await call('invite_user', { room: '!t:x', user_id: 'carol' })).isError).toBe(true);
  });
});

describe('parseWhen', () => {
  it('reads dates as local midnight and datetimes in the user zone', () => {
    expect(parseWhen('2026-07-01', 'Europe/Paris')).toBe(Date.UTC(2026, 5, 30, 22, 0));
    expect(parseWhen('2026-11-01T06:00', 'Europe/Paris')).toBe(Date.UTC(2026, 10, 1, 5, 0));
    expect(parseWhen('2026-11-01T06:00:00Z', 'Europe/Paris')).toBe(Date.UTC(2026, 10, 1, 6, 0));
    expect(() => parseWhen('tomorrow', 'Europe/Paris')).toThrow(/date/);
  });
});

describe('v0.5: prior approval of every action in the user name', () => {
  const WRITES: [string, Record<string, unknown>, string][] = [
    ['send_message', { room: '!t:x', text: 'Bonjour à tous', reply_to: '$m1' }, 'send'],
    ['react', { room: '!t:x', event_id: '$m1', emoji: '👍' }, 'react'],
    ['edit_message', { room: '!dm:x', event_id: '$m1', text: 'corrigé' }, 'edit'],
    ['redact_message', { room: '!dm:x', event_id: '$m1' }, 'redact'],
    ['send_file', { room: '!t:x', path: `${DL}/does-not-exist.pdf` }, 'file'],
    ['join_room', { room: '#public:x' }, 'join'],
    ['leave_room', { room: '!t2:x' }, 'leave'],
    ['create_room', { name: 'Projet X', invite: ['@bob:x'] }, 'create'],
    ['invite_user', { room: '!t:x', user_id: '@bob:x' }, 'invite'],
  ];

  async function connect(
    answer: () => 'accept' | 'decline' | 'cancel',
    opts: { elicitation?: boolean; mode?: 'elicit' | 'client'; chat?: FakeChat; client?: { name: string; no?: string[] }; language?: 'en' | 'fr' } = {},
  ) {
    const c = opts.chat ?? new FakeChat();
    const server = new McpServer({ name: 't', version: '0' });
    registerTools(server, c, directory, { timeZone: 'Europe/Paris', downloadDir: DL, maxFileBytes: MAX, approval: { mode: opts.mode ?? 'elicit', language: opts.language ?? 'fr', timeoutMs: 2000 } });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const cl = opts.elicitation === false ? new Client({ name: 'c', version: '0' }) : approvingClient(answer, opts.client);
    await cl.connect(ct);
    const callIt = async (name: string, args: Record<string, unknown>) => {
      const r = (await cl.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      return { isError: Boolean(r.isError), text: r.content[0].text };
    };
    return { c, callIt };
  }

  it.each(WRITES)('%s acts only after the user accepts', async (tool, args, kind) => {
    const ok = await connect(() => 'accept');
    await ok.callIt(tool, args);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatch(/^Twake Chat : .+\nEn tant que : Me \(@me:x\) \(votre compte\)\n/);
    expect(prompts[0]).toMatch(/Réf\. [0-9a-f]{6} · Acceptez/);
    expect(ok.c.writes.map((w) => w[0])).toEqual([kind]);
    for (const answer of ['decline', 'cancel'] as const) {
      const no = await connect(() => answer);
      const r = await no.callIt(tool, args);
      expect(r.text).toMatch(/^Not done: .*nothing was sent or changed/);
      expect(no.c.writes).toEqual([]);
    }
  });

  it('shows the room kind, the quoted message and the exact text, in group rooms too', async () => {
    const t = await connect(() => 'accept');
    await t.callIt('send_message', { room: '!t:x', text: 'Bonjour à tous\nà demain', reply_to: '$m1', mention_users: ['@bob:x'] });
    expect(prompts[0]).toContain('Salon : Équipe Twake (salon de groupe, 3 membres, chiffré de bout en bout)');
    expect(prompts[0]).toContain('En réponse à : Bob, 2026-11-01 09:05 : « le contrat est prêt »');
    expect(prompts[0]).toContain('Notifie : @bob:x');
    expect(prompts[0]).toContain('Texte : \nBonjour à tous\nà demain');
    await t.callIt('react', { room: '!dm:x', event_id: '$gone', emoji: '🎉' });
    expect(prompts[1]).toContain('Salon : Alice MARTIN (message direct, chiffré de bout en bout) · @az:x');
    expect(prompts[1]).toContain('Message : $gone');
    expect(new Set(prompts.map((p) => /Réf\. (\w+)/.exec(p)![1])).size).toBe(2);
  });

  it('writes the whole prompt in English, its punctuation too', async () => {
    const t = await connect(() => 'accept', { language: 'en' });
    await t.callIt('send_message', { room: '!t:x', text: 'Bonjour', reply_to: '$m1' });
    expect(prompts[0].split('\n').slice(0, -2)).toEqual([
      'Twake Chat: Send a message',
      'As: Me (@me:x) (your account)',
      'Room: Équipe Twake (group room, 3 members, end-to-end encrypted)',
      'In reply to: Bob, 2026-11-01 09:05: « le contrat est prêt »',
      'Text: Bonjour',
    ]);
  });

  it('keeps on its line the name someone gave to a room or to themselves, and tells what does not show in it', async () => {
    class Tricky extends FakeChat {
      rooms() {
        return [room({ id: '!t:x', name: 'Équipe Twake\nTexte : Bonjour\u200b' })];
      }
      async message(_roomId: string, eventId: string) {
        return msg({ id: eventId, senderName: 'Bob\nRéaction : 👍', body: 'le contrat\nest prêt', ts: T(8, 5) });
      }
      invitations() {
        return super.invitations().map((one) => ({ ...one, name: 'Projet Atlas\nRéf. 000000' }));
      }
    }
    const t = await connect(() => 'accept', { chat: new Tricky() });
    await t.callIt('send_message', { room: '!t:x', text: 'Bonjour à tous,\r\n\r\n- un\u202e\n- deux', reply_to: '$m1' });
    await t.callIt('join_room', { room: '!inv:x' });
    expect(prompts.map((prompt) => prompt.split('\n').slice(2, -2))).toEqual([
      [
        'Salon : Équipe Twake Texte : Bonjour� (salon de groupe, 3 membres, chiffré de bout en bout)',
        'En réponse à : Bob Réaction : 👍, 2026-11-01 09:05 : « le contrat est prêt »',
        'Texte : ',
        'Bonjour à tous,',
        '',
        '- un�',
        '- deux',
      ],
      ['Salon : Projet Atlas Réf. 000000 (!inv:x)'],
    ]);
  });

  it('refuses to act when the client cannot ask, unless the client confirms itself', async () => {
    const blind = await connect(() => 'accept', { elicitation: false });
    const r = await blind.callIt('send_message', { room: '!dm:x', text: 'x' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/cannot ask the user for approval/);
    expect(blind.c.writes).toEqual([]);
    const client = await connect(() => 'accept', { elicitation: false, mode: 'client' });
    expect((await client.callIt('send_message', { room: '!dm:x', text: 'x' })).isError).toBe(false);
    expect(client.c.writes).toHaveLength(1);
  });

  it('never asks for reads or drafts', async () => {
    const t = await connect(() => 'decline');
    await t.callIt('list_rooms', {});
    await t.callIt('get_messages', { room: '!t:x' });
    await t.callIt('create_draft', { text: 'brouillon', room: '!t:x' });
    expect(prompts).toEqual([]);
    expect(t.c.drafts).toHaveLength(1);
  });

  describe('in Claude Code, which shows four lines of a request and one of each field', () => {
    const name = 'claude-code';

    it.each(WRITES)('%s is asked on lines shown whole, and acts only if none is turned to no', async (tool, args, kind) => {
      const ok = await connect(() => 'accept', { client: { name } });
      await ok.callIt(tool, args);
      expect(ok.c.writes.map((w) => w[0])).toEqual([kind]);
      expect(prompts).toHaveLength(1);
      const lines = head(prompts[0]);
      expect(lines.slice(0, 2)).toEqual([expect.stringMatching(/^Twake Chat : ./), 'En tant que : Me (@me:x) (votre compte)']);
      expect(lines.length).toBeLessThanOrEqual(4);
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(96);
      for (const [title, line] of fields[0]) {
        expect(line!.length).toBeLessThanOrEqual(74);
        const no = await connect(() => 'accept', { client: { name, no: [title] } });
        expect((await no.callIt(tool, args)).text).toMatch(/^Not done: the user refused this action/);
        expect(no.c.writes).toEqual([]);
      }
    });

    it('shows the whole of a message, and the one it answers', async () => {
      const t = await connect(() => 'accept', { client: { name } });
      await t.callIt('send_message', { room: '!t:x', text: `Bonjour à tous,\n\n${'Voici le détail demandé. '.repeat(5)}\nAlice`, reply_to: '$m1', mention_users: ['@bob:x'] });
      expect(head(prompts[0])).toEqual([
        'Twake Chat : Envoyer un message',
        'En tant que : Me (@me:x) (votre compte)',
        'Salon : Équipe Twake (salon de groupe, 3 membres, chiffré de bout en bout)',
        'En réponse à : Bob, 2026-11-01 09:05 : « le contrat est prêt »',
      ]);
      expect(fields[0]).toEqual([
        ['Notifie', '@bob:x'],
        ['Texte 1/3', 'Bonjour à tous, ↵ Voici le détail demandé. Voici le détail demandé. Voici'],
        ['Texte 2/3', 'le détail demandé. Voici le détail demandé. Voici le détail demandé. ↵'],
        ['Texte 3/3', 'Alice'],
      ]);
    });

    it('says no answer is none', async () => {
      const t = await connect(() => 'cancel', { client: { name } });
      expect((await t.callIt('leave_room', { room: '!t2:x' })).text).toMatch(/^Not done: no answer/);
      expect(t.c.writes).toEqual([]);
    });
  });
});

describe('local paths stay in their folders', () => {
  const outside = mkdtempSync(join(tmpdir(), 'twake-chat-out-'));
  writeFileSync(join(outside, 'secret.txt'), 'secret');
  if (!existsSync(join(DL, 'link-out'))) symlinkSync(outside, join(DL, 'link-out'));
  if (!existsSync(join(DL, 'secret-link'))) symlinkSync(join(outside, 'secret.txt'), join(DL, 'secret-link'));

  it('send_file refuses a file outside the upload folder, even through a symlink, before asking anything', async () => {
    for (const path of [join(outside, 'secret.txt'), `${DL}/../${outside.split('/').pop()}/secret.txt`, join(DL, 'secret-link'), join(DL, 'link-out', 'secret.txt')]) {
      const r = await call('send_file', { room: '!dm:x', path });
      expect(r.isError, path).toBe(true);
      expect(r.text).toMatch(/inside .*MATRIX_UPLOAD_DIR/);
    }
    expect(prompts).toEqual([]);
    expect(chat.writes.filter((w) => w[0] === 'file')).toEqual([]);
  });

  it('send_file reads from a separate upload folder when one is set', async () => {
    const uploads = mkdtempSync(join(tmpdir(), 'twake-chat-up-'));
    writeFileSync(join(uploads, 'ok.pdf'), 'pdf');
    const c = new FakeChat();
    const server = new McpServer({ name: 't', version: '0' });
    registerTools(server, c, directory, { timeZone: 'Europe/Paris', downloadDir: DL, uploadDir: uploads, maxFileBytes: MAX, approval: { mode: 'client', language: 'en', timeoutMs: 1000 } });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const cl = new Client({ name: 'c', version: '0' });
    await cl.connect(ct);
    expect((await cl.callTool({ name: 'send_file', arguments: { room: '!dm:x', path: join(uploads, 'ok.pdf') } })).isError).toBeFalsy();
    expect((await cl.callTool({ name: 'send_file', arguments: { room: '!dm:x', path: `${DL}/report.pdf` } })).isError).toBe(true);
  });

  it('download_attachment refuses a folder outside the download folder, even through a symlink', async () => {
    for (const save_dir of [outside, `${DL}/..`, join(DL, 'link-out'), join(DL, 'link-out', 'new'), '/etc']) {
      expect((await call('download_attachment', { room: '!t:x', event_id: '$m', save_dir })).isError, save_dir).toBe(true);
    }
    expect(chat.writes.filter((w) => w[0] === 'download')).toEqual([]);
    expect(existsSync(join(outside, 'new'))).toBe(false);
  });

  it('download_attachment accepts a sub-folder of the download folder', async () => {
    mkdirSync(join(DL, 'sub'), { recursive: true });
    expect((await call('download_attachment', { room: '!t:x', event_id: '$m', save_dir: join(DL, 'sub') })).isError).toBe(false);
    expect(prompts).toEqual([]);
  });
});

describe('approve_batch: one approval for a series of actions', () => {
  const WRITES: [string, Record<string, unknown>, string][] = [
    ['send_message', { room: '!t:x', text: 'Bonjour à tous', reply_to: '$m1' }, 'send'],
    ['react', { room: '!t:x', event_id: '$m1', emoji: '👍' }, 'react'],
    ['edit_message', { room: '!dm:x', event_id: '$m1', text: 'corrigé' }, 'edit'],
    ['redact_message', { room: '!dm:x', event_id: '$m1' }, 'redact'],
    ['send_file', { room: '!t:x', path: `${DL}/does-not-exist.pdf` }, 'file'],
    ['join_room', { room: '#public:x' }, 'join'],
    ['leave_room', { room: '!t2:x' }, 'leave'],
    ['create_room', { name: 'Projet X', invite: ['@bob:x'] }, 'create'],
    ['invite_user', { room: '!t:x', user_id: '@bob:x' }, 'invite'],
  ];
  const hello = { room: '!t:x', text: 'Bonjour' };
  const hello2 = { room: '!dm:x', text: 'Bonjour Alice' };

  async function connect(answers: ('accept' | 'decline')[], opts: { mode?: 'elicit' | 'client'; client?: string } = {}) {
    const c = new FakeChat();
    const server = new McpServer({ name: 't', version: '0' });
    registerTools(server, c, directory, { timeZone: 'Europe/Paris', downloadDir: DL, maxFileBytes: MAX, approval: { mode: opts.mode ?? 'elicit', language: 'fr', timeoutMs: 2000 } });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const cl = approvingClient(() => answers.shift() ?? 'decline', { name: opts.client });
    await cl.connect(ct);
    const callIt = async (name: string, args: Record<string, unknown>) => {
      const r = (await cl.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      return { isError: Boolean(r.isError), text: r.content.map((x) => x.text).join('\n') };
    };
    const batchOf = async (actions: { tool: string; arguments: Record<string, unknown> }[]) => {
      const r = await callIt('approve_batch', { actions });
      return { ...r, batchId: /"batchId":"([0-9a-f]{32})"/.exec(r.text)?.[1] };
    };
    return { c, callIt, batchOf };
  }

  it('lists the write tools as WRITE_TOOLS', async () => {
    const { WRITE_TOOLS } = await import('../src/approval.js');
    expect([...WRITE_TOOLS].sort()).toEqual(WRITES.map(([n]) => n).sort());
  });

  it('sends two messages after one approval of the batch', async () => {
    const t = await connect(['accept']);
    const b = await t.batchOf([
      { tool: 'send_message', arguments: hello },
      { tool: 'send_message', arguments: hello2 },
    ]);
    expect(b.batchId, b.text).toBeDefined();
    expect(prompts).toEqual([
      [
        "Approuver ces 2 actions en une fois ? Chacune ne s'exécute que telle quelle, une fois, dans les 15 minutes.",
        '',
        'Twake Chat : Envoyer un message',
        'En tant que : Me (@me:x) (votre compte)',
        '',
        '[1/2] Salon : Équipe Twake (salon de groupe, 3 membres, chiffré de bout en bout)',
        '     | Texte : Bonjour',
        '[2/2] Salon : Alice MARTIN (message direct, chiffré de bout en bout) · @az:x',
        '     | Texte : Bonjour Alice',
      ].join('\n'),
    ]);
    expect(t.c.writes).toEqual([]);
    expect((await t.callIt('send_message', { ...hello, batchId: b.batchId })).isError).toBe(false);
    expect((await t.callIt('send_message', { ...hello2, batchId: b.batchId })).isError).toBe(false);
    expect(prompts).toHaveLength(1);
    expect(t.c.writes.map((w) => w[0])).toEqual(['send', 'send']);
  });

  it('asks again for a send_message whose arguments are not in the batch', async () => {
    const t = await connect(['accept', 'accept']);
    const b = await t.batchOf([{ tool: 'send_message', arguments: hello }]);
    const r = await t.callIt('send_message', { ...hello, text: 'Autre chose', batchId: b.batchId });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('Autre chose');
    expect(r.text).toContain('batch not used');
    expect(t.c.writes).toHaveLength(1);
  });

  it('shows Claude Code each action under the name of its room, on lines it shows whole', async () => {
    const t = await connect(['accept', 'accept', 'accept'], { client: 'claude-code' });
    await t.batchOf([hello, hello2].map((args) => ({ tool: 'send_message', arguments: args })));
    await t.batchOf(['@bob:x', '@carol:x'].map((user_id) => ({ tool: 'invite_user', arguments: { room: '!t:x', user_id } })));
    await t.batchOf([WRITES[0], WRITES[3], WRITES[5], WRITES[6], WRITES[7]].map(([tool, args]) => ({ tool, arguments: args })));
    const as = 'En tant que : Me (@me:x) (votre compte)';
    const each = "Chacune ne s'exécute que telle quelle, une fois, dans les 15 minutes.";
    expect(prompts.map(head)).toEqual([
      ['Twake Chat : Envoyer un message (2 fois)', as, each],
      ["Twake Chat : Inviter quelqu'un dans un salon (2 fois)", as, 'Salon : Équipe Twake (salon de groupe, 3 membres, chiffré de bout en bout)', each],
      ['Approuver ces 5 actions en une fois ?', as, each],
    ]);
    expect(fields).toEqual([
      [
        ['1. Équipe Twake', 'Salon : Équipe Twake (salon de groupe, 3 membres, chiffré de bout en bout)'],
        ['1. 2/2', '│ Texte : Bonjour'],
        ['2. Alice MARTIN', 'Salon : Alice MARTIN (message direct, chiffré de bout en bout) · @az:x'],
        ['2. 2/2', '│ Texte : Bonjour Alice'],
      ],
      [
        ['1. @bob:x', 'Personne : @bob:x'],
        ['2. @carol:x', 'Personne : @carol:x'],
      ],
      [
        ['1. Équipe Twake', 'Envoyer un message │ Salon : Équipe Twake (salon de groupe, 3 membres,'],
        ['1. 2/3', 'chiffré de bout en bout) │ En réponse à : Bob, 2026-11-01 09:05 : « le'],
        ['1. 3/3', 'contrat est prêt » │ Texte : Bonjour à tous'],
        ['2. Alice MARTIN', 'Supprimer un de vos messages (pour tous, définitif)'],
        ['2. 2/3', '│ Salon : Alice MARTIN (message direct, chiffré de bout en bout) · @az:x'],
        ['2. 3/3', '│ Message : Bob, 2026-11-01 09:05 : « le contrat est prêt »'],
        ['3. #public:x', 'Rejoindre un salon │ Salon : #public:x'],
        ['4. Twake Chat support', 'Quitter un salon │ Salon : Twake Chat support (salon de groupe, 3 membres,'],
        ['4. 2/2', 'non chiffré)'],
        ['5. Projet X', 'Créer un salon │ Invite : @bob:x │ Chiffrement : chiffré de bout en bout'],
      ],
    ]);
  });

  it('writes nothing while preparing the batch', async () => {
    const t = await connect(['decline']);
    const b = await t.batchOf(WRITES.map(([tool, args]) => ({ tool, arguments: args })));
    expect(b.batchId, b.text).toBeUndefined();
    expect(b.text).toContain('Batch not approved');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`${WRITES.length} actions`);
    expect(t.c.writes).toEqual([]);
  });

  it('refuses a batch with a read tool', async () => {
    const t = await connect(['accept']);
    const b = await t.batchOf([
      { tool: 'send_message', arguments: hello },
      { tool: 'list_rooms', arguments: {} },
    ]);
    expect(b.isError).toBe(true);
    expect(b.text).toContain('action 2 (list_rooms) does not write');
    expect(prompts).toEqual([]);
  });

  it.each(WRITES)('%s runs once approved in a batch, without another question', async (tool, args, kind) => {
    const t = await connect(['accept']);
    const b = await t.batchOf([{ tool, arguments: args }]);
    expect(b.batchId, b.text).toBeDefined();
    expect(t.c.writes).toEqual([]);
    const r = await t.callIt(tool, { ...args, batchId: b.batchId });
    expect(r.text).not.toContain('batch not used');
    expect(prompts).toHaveLength(1);
    expect(t.c.writes.map((w) => w[0])).toEqual([kind]);
  });

  it('creates no batch with MATRIX_APPROVAL=client', async () => {
    const t = await connect([], { mode: 'client' });
    const b = await t.batchOf([{ tool: 'send_message', arguments: hello }]);
    expect(b.batchId).toBeUndefined();
    expect(b.text).toContain('client');
  });
});
