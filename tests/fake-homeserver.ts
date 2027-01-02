/**
 * A homeserver as small as matrix-js-sdk and its Rust crypto need to start: joined rooms that can be renamed, the
 * presence of another user (Synapse sends presence by default), a sync token that moves with each change, and the /sync
 * requests it received, to tell a full sync from one that resumes (`since`). Long polls wait for a change or their
 * timeout. A client that comes back (`since`, no timeout) gets what it missed after CATCH_UP_MS, as from a homeserver
 * working it out. Each room has a member list (/members), which syncs leave to it, and the messages posted to it
 * (/messages, newest first, and /event/ for one of them). A sync brings the last events of a room only, as many as its
 * filter asks, or 10 as Synapse does. It keeps what a client sends, encrypted or not, and the files it uploads.
 */
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface SyncRequest {
  since?: string;
}

export interface FakeHomeserver {
  url: string;
  /** every /sync it received, in order */
  syncs: SyncRequest[];
  /** the token of a client that is up to date */
  token(): string;
  /** a new name for a room, in the next sync */
  rename(roomId: string, name: string): void;
  /**
   * who is in a room now, as its member list (/members) says: no sync tells it, as a sync that loads members lazily
   * leaves out those who joined or left without posting since its token
   */
  setMembers(roomId: string, userIds: string[]): void;
  /**
   * a message, in the next sync and in the room's history: a text, or a whole content (an edit; an encrypted message, when
   * it has an `algorithm`; a reaction, when it annotates another event). Returns its id
   */
  post(roomId: string, sender: string, content: string | Record<string, unknown>, ts: number): string;
  /** a message emptied in the room's history, as a redaction leaves it */
  redact(roomId: string, eventId: string): void;
  /** the user has read a room up to this message, in the next sync and in a first one */
  markRead(roomId: string, eventId: string, type?: 'm.read' | 'm.read.private'): void;
  /** the user's rooms with each person (`m.direct`), in the first sync */
  setDirect(rooms: Record<string, string[]>): void;
  /** the rooms whose history was asked for (/messages), in order */
  reads: string[];
  /** the files it has, by their mxc:// address: bytes, or what answers a download */
  media: Map<string, Uint8Array | ((res: ServerResponse) => void)>;
  /** the downloads it was asked for, in order: a path of the authenticated media (v1) or of the older ones (v3) */
  downloads: string[];
  /** whether it serves authenticated media; an older homeserver does not */
  authenticatedMedia: boolean;
  /** an event of a room, as it was sent */
  event(roomId: string, eventId: string): { type: string; content: unknown } | undefined;
  close(): Promise<void>;
}

const CATCH_UP_MS = 500;

const json = (res: ServerResponse, status: number, body: unknown) => {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/** How many events of a room a sync brings: what its filter asks (JSON in a first sync, an id later), or 10 */
const eventsAsked = (filter: string | null): number => (filter?.startsWith('{') ? JSON.parse(filter).room?.timeline?.limit : undefined) ?? 10;

const joined = (limit: number, state: unknown[], timeline: unknown[] = [], ephemeral: unknown[] = []) => ({
  state: { events: state },
  timeline: { events: timeline.slice(-limit), limited: timeline.length > limit, prev_batch: 'p0' },
  ephemeral: { events: ephemeral },
  account_data: { events: [] },
  unread_notifications: { notification_count: 0, highlight_count: 0 },
});

/** `rooms`: the name of each room the user joined, by room id; `encrypted`: those end-to-end encrypted */
export async function startFakeHomeserver(userId: string, rooms: Record<string, string>, encrypted: string[] = []): Promise<FakeHomeserver> {
  const syncs: SyncRequest[] = [];
  const names = { ...rooms };
  const members: Record<string, string[]> = {};
  /** each change, at the position of the token that follows it; `ephemeral` for a read receipt */
  const changes: { position: number; roomId: string; event: unknown; ephemeral: boolean }[] = [];
  /** the messages of each room, oldest first */
  const posted: Record<string, { type: string; event_id: string; origin_server_ts: number; content: unknown }[]> = {};
  const media: FakeHomeserver['media'] = new Map();
  const downloads: string[] = [];
  /** the user's read receipts of each room */
  const receipts: Record<string, unknown[]> = {};
  const reads: string[] = [];
  let direct: Record<string, string[]> = {};
  let position = 1;
  const token = () => `s${position}`;
  const positionOf = (since: string) => Number(since.slice(1)) || 0;
  const waiting = new Set<() => void>();

  let events = 0;
  const event = (type: string, content: unknown, stateKey = '') => {
    events += 1;
    return { type, state_key: stateKey, content, sender: userId, event_id: `$e${events}`, origin_server_ts: 1_700_000_000_000 + events };
  };
  const stateOf = (id: string, name: string) => [
    event('m.room.create', { creator: userId, room_version: '10' }),
    event('m.room.member', { membership: 'join' }, userId),
    event('m.room.name', { name }),
    ...(encrypted.includes(id) ? [event('m.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' })] : []),
  ];

  const sync = async (res: ServerResponse, since: string | undefined, timeout: number, limit: number) => {
    syncs.push({ since });
    const missed = () => (since === undefined ? [] : changes.filter((c) => c.position > positionOf(since)));
    if (since !== undefined && timeout === 0 && missed().length > 0) await new Promise((resolve) => setTimeout(resolve, CATCH_UP_MS));
    // nothing new after a token: hold the long poll until a change, its timeout, or until the client gives up
    if (since !== undefined && timeout > 0 && missed().length === 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, timeout);
        function done() {
          clearTimeout(timer);
          waiting.delete(done);
          resolve();
        }
        waiting.add(done);
        res.on('close', done);
      });
    }
    const join: Record<string, unknown> = {};
    if (since === undefined) for (const [id, name] of Object.entries(names)) join[id] = joined(limit, stateOf(id, name), posted[id], receipts[id]);
    const news = missed();
    for (const id of new Set(news.map((c) => c.roomId))) {
      const eventsOf = (ephemeral: boolean) => news.filter((c) => c.roomId === id && c.ephemeral === ephemeral).map((c) => c.event);
      join[id] = joined(limit, [], eventsOf(false), eventsOf(true));
    }
    json(res, 200, {
      next_batch: token(),
      rooms: { join, invite: {}, leave: {} },
      account_data: { events: since === undefined ? [{ type: 'm.direct', content: direct }] : [] },
      presence: { events: since === undefined ? [{ type: 'm.presence', sender: '@bob:example.com', content: { presence: 'online', last_active_ago: 1000 } }] : [] },
      to_device: { events: [] },
      device_lists: { changed: [], left: [] },
      device_one_time_keys_count: { signed_curve25519: 50 },
    });
  };

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const download = /^\/_matrix\/(client\/v1\/media|media\/v3)\/download\/([^/]+)\/([^/]+)$/.exec(path);
    if (download) {
      downloads.push(path);
      if (download[1] === 'client/v1/media' && !homeserver.authenticatedMedia) return json(res, 404, { errcode: 'M_UNRECOGNIZED', error: 'no authenticated media here' });
      if (download[1] === 'client/v1/media' && !req.headers.authorization) return json(res, 401, { errcode: 'M_MISSING_TOKEN', error: 'no token' });
      const file = media.get(`mxc://${decodeURIComponent(download[2])}/${decodeURIComponent(download[3])}`);
      if (!file) return json(res, 404, { errcode: 'M_NOT_FOUND', error: 'no such file' });
      if (typeof file === 'function') return file(res);
      return void res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': file.length }).end(file);
    }
    if (path === '/_matrix/media/v3/upload') {
      const uri = `mxc://example.com/upload${media.size + 1}`;
      media.set(uri, Buffer.concat(chunks));
      return json(res, 200, { content_uri: uri });
    }
    const sent = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/send\/([^/]+)\/[^/]+$/.exec(path);
    if (sent) return json(res, 200, { event_id: add(decodeURIComponent(sent[1]), userId, decodeURIComponent(sent[2]), JSON.parse(Buffer.concat(chunks).toString()), Date.now()) });
    if (path === '/_matrix/client/versions') return json(res, 200, { versions: ['v1.1', 'v1.5', 'v1.11', 'v1.12'], unstable_features: {} });
    if (path === '/_matrix/client/v3/sync') return sync(res, url.searchParams.get('since') ?? undefined, Number(url.searchParams.get('timeout') ?? 0), eventsAsked(url.searchParams.get('filter')));
    if (path.startsWith('/_matrix/client/v3/pushrules')) return json(res, 200, { global: { override: [], content: [], room: [], sender: [], underride: [] } });
    if (/^\/_matrix\/client\/v3\/user\/[^/]+\/filter$/.test(path)) return json(res, 200, { filter_id: '1' });
    if (path === '/_matrix/client/v3/keys/upload') return json(res, 200, { one_time_key_counts: { signed_curve25519: 50 } });
    if (path === '/_matrix/client/v3/keys/query') return json(res, 200, { device_keys: {}, failures: {} });
    if (path === '/_matrix/client/v3/room_keys/version') return json(res, 404, { errcode: 'M_NOT_FOUND', error: 'No current backup version' });
    if (path.startsWith('/_matrix/client/v3/profile/')) return json(res, 200, { displayname: 'Alice Example' });
    const roomMembers = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/members$/.exec(path);
    if (roomMembers) {
      const roomId = decodeURIComponent(roomMembers[1]);
      const chunk = (members[roomId] ?? [userId]).map((member) => ({ ...event('m.room.member', { membership: 'join' }, member), sender: member, room_id: roomId }));
      return json(res, 200, { chunk });
    }
    const roomMessages = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/messages$/.exec(path);
    if (roomMessages) {
      const roomId = decodeURIComponent(roomMessages[1]);
      reads.push(roomId);
      const newest = [...(posted[roomId] ?? [])].reverse();
      const from = Number(url.searchParams.get('from') ?? 0);
      const end = from + Number(url.searchParams.get('limit') ?? 10);
      return json(res, 200, { start: String(from), chunk: newest.slice(from, end), ...(end < newest.length ? { end: String(end) } : {}) });
    }
    const oneEvent = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/event\/([^/]+)$/.exec(path);
    if (oneEvent) {
      const [roomId, eventId] = oneEvent.slice(1).map(decodeURIComponent);
      const found = posted[roomId]?.find((message) => message.event_id === eventId);
      return found ? json(res, 200, found) : json(res, 404, { errcode: 'M_NOT_FOUND', error: 'no such event' });
    }
    json(res, 404, { errcode: 'M_UNRECOGNIZED', error: `not in the fake homeserver: ${req.method} ${path}` });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const change = (roomId: string, what: unknown, ephemeral = false) => {
    position += 1;
    changes.push({ position, roomId, event: what, ephemeral });
    for (const wake of [...waiting]) wake();
  };
  const add = (roomId: string, sender: string, type: string, content: unknown, ts: number) => {
    events += 1;
    const message = { type, sender, event_id: `$m${events}`, origin_server_ts: ts, content };
    posted[roomId] = [...(posted[roomId] ?? []), message];
    change(roomId, message);
    return message.event_id;
  };
  const homeserver: FakeHomeserver = {
    url: `http://127.0.0.1:${port}`,
    syncs,
    reads,
    media,
    downloads,
    authenticatedMedia: true,
    event: (roomId, eventId) => posted[roomId]?.find((message) => message.event_id === eventId),
    token,
    rename: (roomId, name) => {
      names[roomId] = name;
      change(roomId, event('m.room.name', { name }));
    },
    post: (roomId, sender, content, ts) => {
      const whole: Record<string, unknown> = typeof content === 'string' ? { msgtype: 'm.text', body: content } : content;
      const reaction = (whole['m.relates_to'] as { rel_type?: string } | undefined)?.rel_type === 'm.annotation';
      return add(roomId, sender, 'algorithm' in whole ? 'm.room.encrypted' : reaction ? 'm.reaction' : 'm.room.message', whole, ts);
    },
    redact: (roomId, eventId) => {
      for (const message of posted[roomId] ?? []) if (message.event_id === eventId) message.content = {};
    },
    markRead: (roomId, eventId, type = 'm.read') => {
      // read a second after it was sent
      const ts = posted[roomId].find((message) => message.event_id === eventId)!.origin_server_ts + 1000;
      const receipt = { type: 'm.receipt', content: { [eventId]: { [type]: { [userId]: { ts } } } } };
      receipts[roomId] = [...(receipts[roomId] ?? []), receipt];
      change(roomId, receipt, true);
    },
    setDirect: (map) => {
      direct = map;
    },
    setMembers: (roomId, userIds) => {
      members[roomId] = userIds;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  return homeserver;
}
