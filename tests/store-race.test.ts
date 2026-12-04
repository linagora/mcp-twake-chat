/**
 * One process per device store, even when several start at the same moment (the shared mode of mcp-twake-ai makes
 * that the normal case): the lock must never have two holders.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { acquireStoreLock, StoreInUseError } from '../src/store.js';

// the built module: these processes run plain node
const store = fileURLToPath(new URL('../build/store.js', import.meta.url));
const temp = () => mkdtempSync(join(tmpdir(), 'chat-lock-race-'));

/**
 * n processes take the lock at the same instant, once all of them have started (a loaded runner can be slow to start
 * one), and say whether they hold it. A holder keeps the lock until every process has tried: a process that
 * tries after the holder exited rightly takes over its stale lock, and must not count as a second holder.
 * The last process tries lateMs after the others.
 */
async function race(dir: string, n: number, lateMs = 0): Promise<string[]> {
  const script = (late: number) => `
    const { acquireStoreLock } = await import(${JSON.stringify(pathToFileURL(store).href)});
    const { createInterface } = await import('node:readline');
    const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    process.stdout.write('ready\\n');
    const at = Number((await lines.next()).value) + ${late};
    while (Date.now() < at) {}
    let outcome;
    try { acquireStoreLock(${JSON.stringify(dir)}); outcome = 'held'; }
    catch (e) { outcome = e.name === 'StoreInUseError' ? 'in use' : 'failed: ' + e.message; }
    process.stdout.write(outcome + '\\n');
    await lines.next(); // stdin closes once every process has tried
  `;
  const children = Array.from({ length: n }, (_, i) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script(i === n - 1 ? lateMs : 0)], { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const closed = new Promise((resolve) => child.on('close', resolve));
    return { child, closed, next: async (): Promise<string> => (await lines.next()).value ?? 'exited' };
  });
  try {
    expect(await Promise.all(children.map(({ next }) => next()))).toEqual(Array(n).fill('ready'));
    const at = Date.now() + 100;
    for (const { child } of children) child.stdin.write(`${at}\n`);
    return await Promise.all(children.map(({ next }) => next()));
  } finally {
    for (const { child } of children) child.stdin.end();
    await Promise.all(children.map(({ closed }) => closed));
  }
}

/** one holder, every other process refused because the store is in use (exit 75), none failing otherwise */
const oneHolder = (n: number) => ['held', ...Array(n - 1).fill('in use')];

describe.skipIf(!existsSync(store))('the store lock under simultaneous starts', () => {
  it('waits for a lock being written instead of taking it for a stale one', async () => {
    const dir = temp();
    const lock = join(dir, '.lock');
    // another process created the lock and has not written its pid yet: it does 150 ms later
    writeFileSync(lock, '');
    const writer = spawn(process.execPath, ['-e', `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(lock)}, '${process.ppid}'), 150)`]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    let caught: unknown;
    try {
      acquireStoreLock(dir);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(StoreInUseError);
    await new Promise((resolve) => writer.once('exit', resolve));
  });

  it('has one holder when several processes take over a stale lock at once', { timeout: 120_000 }, async () => {
    for (let round = 0; round < 12; round++) {
      const dir = temp();
      writeFileSync(join(dir, '.lock'), '999999999\n');
      expect((await race(dir, 4)).sort()).toEqual(oneHolder(4));
    }
  });

  it('refuses a process that starts late while the holder still runs (a slow start)', { timeout: 30_000 }, async () => {
    expect(await race(temp(), 2, 1500)).toEqual(oneHolder(2));
  });

  it('has one holder when several processes take a new store at once', { timeout: 120_000 }, async () => {
    for (let round = 0; round < 12; round++) expect((await race(temp(), 4)).sort()).toEqual(oneHolder(4));
  });
});
