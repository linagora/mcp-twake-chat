import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { acquireStoreLock, exitCodeOf, loadOrCreateStoreKey, StoreInUseError } from '../src/store.js';

/**
 * Names that cannot be created for the next few attempts, with EPERM: on Windows a file deleted while another process
 * still has it open (a reader of the lock, an antivirus) keeps its name, "delete pending", until that handle closes.
 */
const deletePending = vi.hoisted(() => new Map<string, number>());
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const refuse = (path: unknown) => {
    const left = deletePending.get(String(path)) ?? 0;
    if (!left) return;
    deletePending.set(String(path), left - 1);
    throw Object.assign(new Error(`EPERM: operation not permitted, open '${String(path)}'`), { code: 'EPERM' });
  };
  return {
    ...fs,
    linkSync: (existing: string, path: string) => (refuse(path), fs.linkSync(existing, path)),
    openSync: (path: string, ...rest: [string, number]) => (refuse(path), fs.openSync(path, ...rest)),
  };
});

const dir = () => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'mcp-chat-store-'));

describe('acquireStoreLock', () => {
  it('refuses a second holder while the first process is alive', () => {
    const d = dir();
    const lock = acquireStoreLock(d);
    expect(readFileSync(join(d, '.lock'), 'utf8').trim()).toBe(String(process.pid));
    expect(() => acquireStoreLock(d)).toThrow(/already used by process \d+/);
    lock.release();
    acquireStoreLock(d).release();
  });

  it('reports a store held by another living process with the exit code 75', () => {
    const d = dir();
    // the parent of this test process is alive and is not this process
    writeFileSync(join(d, '.lock'), `${process.ppid}\n`);
    let caught: unknown;
    try {
      acquireStoreLock(d);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(StoreInUseError);
    expect((caught as Error).message).toMatch(new RegExp(`already used by process ${process.ppid}`));
    expect(exitCodeOf(caught)).toBe(75);
    expect(exitCodeOf(new Error('x'))).toBe(1);
    // held by this very process: a plain error, not "another process"
    const own = dir();
    const lock = acquireStoreLock(own);
    let mine: unknown;
    try {
      acquireStoreLock(own);
    } catch (e) {
      mine = e;
    }
    expect(mine).not.toBeInstanceOf(StoreInUseError);
    lock.release();
  });

  it('takes over a lock left by a dead process', () => {
    const d = dir();
    writeFileSync(join(d, '.lock'), '999999999');
    const lock = acquireStoreLock(d);
    expect(readFileSync(join(d, '.lock'), 'utf8').trim()).toBe(String(process.pid));
    lock.release();
  });

  it('on Windows, waits for a lock or a take-over guard being deleted (EPERM) instead of failing', () => {
    // the lock another process has just removed: link and create both meet the pending name
    const fresh = dir();
    deletePending.set(join(fresh, '.lock'), 3);
    const lock = acquireStoreLock(fresh, 'win32');
    expect(readFileSync(join(fresh, '.lock'), 'utf8').trim()).toBe(String(process.pid));
    lock.release();
    // the guard another process has just removed after its take-over
    const stale = dir();
    writeFileSync(join(stale, '.lock'), '999999999\n');
    deletePending.set(join(stale, '.lock.takeover'), 2);
    const taken = acquireStoreLock(stale, 'win32');
    expect(readFileSync(join(stale, '.lock'), 'utf8').trim()).toBe(String(process.pid));
    taken.release();
    expect(deletePending.get(join(stale, '.lock.takeover'))).toBe(0);
  });

  it('on POSIX, still creates the lock in two steps where link() is refused (a file system without hard links)', () => {
    const d = dir();
    deletePending.set(join(d, '.lock'), 1);
    const lock = acquireStoreLock(d, 'linux');
    expect(readFileSync(join(d, '.lock'), 'utf8').trim()).toBe(String(process.pid));
    lock.release();
  });
});

describe('loadOrCreateStoreKey', () => {
  it('creates a private 32-byte key once, then reuses it', () => {
    const d = dir();
    const file = join(d, 'sub', 'store.key');
    const k1 = loadOrCreateStoreKey(file);
    expect(k1).toHaveLength(32);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(loadOrCreateStoreKey(file)).toEqual(k1);
  });

  it('takes its own key on Windows, where files have no POSIX mode (they read as 0666)', () => {
    const d = dir();
    const f = join(d, 'k');
    writeFileSync(f, Buffer.alloc(32, 7).toString('base64'), { mode: 0o644 });
    expect(loadOrCreateStoreKey(f, 'win32')).toEqual(new Uint8Array(Buffer.alloc(32, 7)));
    expect(loadOrCreateStoreKey(join(d, 'sub', 'new.key'), 'win32')).toHaveLength(32);
  });

  it('rejects a key file readable by others or of the wrong size', () => {
    const d = dir();
    const f = join(d, 'k');
    writeFileSync(f, Buffer.alloc(32).toString('base64'), { mode: 0o644 });
    expect(() => loadOrCreateStoreKey(f, 'linux')).toThrow(/0600/);
    writeFileSync(join(d, 'k2'), 'c2hvcnQ=', { mode: 0o600 });
    expect(() => loadOrCreateStoreKey(join(d, 'k2'))).toThrow(/32 bytes/);
  });
});
