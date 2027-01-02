/**
 * The file of a message read in memory (get_attachment_file): from a clear room, and from an encrypted one, where the
 * real SDK and Rust crypto encrypted both the message and its file. Against a fake homeserver; the tests share the store
 * and the homeserver.
 */
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { MatrixChat } from '../src/matrix.js';
import { FileTooLarge } from '../src/service.js';
import { StaticTokenProvider } from '../src/token.js';
import { startFakeHomeserver, type FakeHomeserver } from './fake-homeserver.js';

const ME = '@alice:example.com';
const BOB = '@bob:example.com';
const CLEAR = '!clear:example.com';
const SECRET = '!secret:example.com';
const DEVICE = 'DEVICEONE';
const MIB = 1024 * 1024;
const PDF = Buffer.from('%PDF-1.7\n\0\xff\xfe the budget of Atlas\n', 'latin1');
const home = mkdtempSync(join(tmpdir(), 'chat-attachment-'));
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
  homeserver = await startFakeHomeserver(ME, { [CLEAR]: 'Team', [SECRET]: 'Secret' }, [SECRET]);
  chat = await MatrixChat.open({ config, endpoints: { homeserverUrl: homeserver.url }, tokens: new StaticTokenProvider('token', DEVICE), log: () => {} });
}, 60_000);
afterAll(async () => {
  await chat?.close();
  await homeserver.close();
});
afterEach(() => {
  vi.restoreAllMocks();
  homeserver.authenticatedMedia = true;
  homeserver.downloads.length = 0;
});

/** A message of Bob's with this file, as its content says it (`more`). Returns its id. */
const posted = (file: Uint8Array | ((res: ServerResponse) => void), more: Record<string, unknown> = {}): string => {
  const url = `mxc://example.com/file${homeserver.media.size + 1}`;
  homeserver.media.set(url, file);
  return homeserver.post(CLEAR, BOB, { msgtype: 'm.file', body: 'budget.pdf', url, info: { mimetype: 'application/pdf', size: PDF.length }, ...more }, Date.now());
};

describe('readAttachment', () => {
  it('gives the file of an encrypted room, decrypted, and writes nothing to the disk', { timeout: 30_000 }, async () => {
    const path = join(home, 'budget.pdf');
    writeFileSync(path, PDF);
    const { eventId } = await chat.sendFile(SECRET, { path });
    // what the homeserver holds says nothing of the file
    const sent = homeserver.event(SECRET, eventId)!;
    expect(sent.type).toBe('m.room.encrypted');
    expect(JSON.stringify(sent)).not.toContain('budget');
    const stored = [...homeserver.media.values()].at(-1) as Uint8Array;
    expect(Buffer.from(stored).equals(PDF)).toBe(false);

    const before = readdirSync(home);
    const file = await chat.readAttachment(SECRET, eventId, 5 * MIB);
    expect({ ...file, bytes: Buffer.from(file.bytes).equals(PDF) }).toEqual({ name: 'budget.pdf', mimetype: 'application/pdf', bytes: true });
    expect(readdirSync(home)).toEqual(before);
    expect(existsSync(config.downloadDir)).toBe(false);
  });

  it('gives the file of a clear room, from a homeserver with or without authenticated media', async () => {
    const eventId = posted(PDF);
    expect(Buffer.from((await chat.readAttachment(CLEAR, eventId, 5 * MIB)).bytes).equals(PDF)).toBe(true);
    homeserver.authenticatedMedia = false;
    expect(Buffer.from((await chat.readAttachment(CLEAR, eventId, 5 * MIB)).bytes).equals(PDF)).toBe(true);
    expect(homeserver.downloads.map((path) => path.split('/').slice(2, 4).join('/'))).toEqual(['client/v1', 'client/v1', 'media/v3']);
  });

  it('refuses a file over the limit without reading it, whatever its sender says it weighs', async () => {
    let written = 0;
    const large = (res: ServerResponse) => {
      res.writeHead(200, { 'content-length': 25 * MIB });
      const more = () => {
        while (written < 25 * MIB) {
          written += MIB;
          if (!res.write(Buffer.alloc(MIB))) return void res.once('drain', more);
        }
        res.end();
      };
      more();
    };
    const eventId = posted(large, { body: 'talk.pptx', info: { size: 10 } });
    await expect(chat.readAttachment(CLEAR, eventId, 5 * MIB)).rejects.toThrow(
      new FileTooLarge('talk.pptx was not read: it is 25 MiB, and files of 5 MiB at most are given (MATRIX_MAX_FILE_MIB)'),
    );
    expect(written).toBeLessThan(25 * MIB);
    // at its highest, the setting is not named: a model would advise raising it
    await expect(chat.readAttachment(CLEAR, posted(large, { body: 'talk.pptx' }), 20 * MIB)).rejects.toThrow(
      new FileTooLarge('talk.pptx was not read: it is 25 MiB, and files of 20 MiB at most are given'),
    );
    // one byte over the limit is not said to be the limit
    await expect(chat.readAttachment(CLEAR, posted(new Uint8Array(MIB + 1)), MIB)).rejects.toThrow('budget.pdf was not read: it is 1.1 MiB, and files of 1 MiB at most');
    // and a small file is given, even when its sender says it is huge
    const small = await chat.readAttachment(CLEAR, posted(PDF, { info: { size: 900 * MIB } }), MIB);
    expect(small.bytes).toHaveLength(PDF.length);
  });

  it('stops reading a file whose size the homeserver does not say, once over the limit', async () => {
    let closed = false;
    const endless = (res: ServerResponse) => {
      res.writeHead(200);
      const timer = setInterval(() => res.write(Buffer.alloc(MIB / 4)), 1);
      res.on('close', () => {
        closed = true;
        clearInterval(timer);
      });
    };
    await expect(chat.readAttachment(CLEAR, posted(endless), MIB)).rejects.toThrow('budget.pdf was not read: it is more than 1 MiB');
    await vi.waitFor(() => expect(closed).toBe(true));
  });

  it('gives a file of exactly the limit', async () => {
    expect((await chat.readAttachment(CLEAR, posted(new Uint8Array(MIB)), MIB)).bytes).toHaveLength(MIB);
  });

  it("cleans the name, and keeps the sender's type only when it is one", async () => {
    const read = async (more: Record<string, unknown>) => {
      const { name, mimetype } = await chat.readAttachment(CLEAR, posted(PDF, more), MIB);
      return [name, mimetype];
    };
    expect(await read({ filename: '../../facture\u202Efdp.exe', body: 'see attached' })).toEqual(['facture_fdp.exe', 'application/pdf']);
    expect(await read({ info: { mimetype: 'image/png; charset=binary' } })).toEqual(['budget.pdf', 'image/png']);
    for (const mimetype of [undefined, '', 'pdf', { a: 1 }]) expect(await read({ info: { mimetype } })).toEqual(['budget.pdf', 'application/pdf']);
    expect(await read({ body: 'notes', info: undefined })).toEqual(['notes', 'application/octet-stream']);
  });

  it('says that the file was not read when it takes too long to come', async () => {
    const late = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(late.signal);
    const stalled = (res: ServerResponse) => {
      res.writeHead(200, { 'content-length': 100 });
      res.write('start');
      setTimeout(() => late.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 20);
    };
    await expect(chat.readAttachment(CLEAR, posted(stalled), MIB)).rejects.toThrow('the homeserver did not send this file within 45 s: it was not read');
    expect(timeout).toHaveBeenCalledWith(45_000);
  });

  it('says when a message has no file', async () => {
    await expect(chat.readAttachment(CLEAR, homeserver.post(CLEAR, BOB, 'hello', Date.now()), MIB)).rejects.toThrow('this message has no attachment');
  });
});

describe('downloadAttachment', () => {
  it('saves the same file, whatever its size', async () => {
    const saved = await chat.downloadAttachment(CLEAR, posted(new Uint8Array(6 * MIB)), join(home, 'saved'));
    expect(saved).toEqual({ path: join(home, 'saved', 'budget.pdf'), name: 'budget.pdf', mimetype: 'application/pdf', size: 6 * MIB });
  });
});
