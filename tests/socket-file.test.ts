/** The socket of the shared mode lives in a folder only this account can enter; a socket left by a dead server goes. */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { prepareSocket, removeSocket } from '../src/socket-file.js';

// short paths: a socket path must stay under 100 bytes, and macOS's tmpdir() is long
const temp = () => mkdtempSync('/tmp/chat-sock-');
const listen = (path: string) => new Promise<Server>((resolve) => { const s = createServer(); s.listen(path, () => resolve(s)); });

describe.skipIf(process.platform === 'win32')('prepareSocket', () => {
  it('creates the folder 0700 and leaves nothing in it', () => {
    const dir = join(temp(), 'agent');
    prepareSocket(join(dir, 'server.sock'));
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    expect(existsSync(join(dir, 'server.sock'))).toBe(false);
  });

  it('refuses a folder other accounts can enter', () => {
    const dir = temp();
    chmodSync(dir, 0o755);
    expect(() => prepareSocket(join(dir, 'server.sock'))).toThrow(/open to other accounts/);
  });

  it('refuses a folder of another account', () => {
    const dir = temp();
    chmodSync(dir, 0o700);
    expect(() => prepareSocket(join(dir, 'server.sock'), lstatSync(dir).uid + 1)).toThrow(/another account/);
  });

  it('refuses a symbolic link in place of the folder', () => {
    const root = temp();
    mkdirSync(join(root, 'real'), { mode: 0o700 });
    symlinkSync(join(root, 'real'), join(root, 'agent'));
    expect(() => prepareSocket(join(root, 'agent', 'server.sock'))).toThrow(/not a folder/);
  });

  it('removes a socket a dead server left', async () => {
    const dir = temp();
    chmodSync(dir, 0o700);
    const path = join(dir, 'server.sock');
    // a server killed with SIGKILL leaves its socket file behind
    const dead = spawn(process.execPath, ['-e', "require('net').createServer().listen(process.argv[1])", path], { stdio: 'ignore' });
    for (let i = 0; i < 100 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 50));
    dead.kill('SIGKILL');
    await new Promise((r) => dead.once('exit', r));
    expect(lstatSync(path).isSocket()).toBe(true);
    prepareSocket(path);
    expect(existsSync(path)).toBe(false);
  });

  it('removes nothing that is not a socket', () => {
    const dir = temp();
    chmodSync(dir, 0o700);
    const path = join(dir, 'server.sock');
    writeFileSync(path, 'keep me');
    expect(() => prepareSocket(path)).toThrow(/not a socket: nothing was removed/);
    expect(existsSync(path)).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('removeSocket', () => {
  it('removes the socket only while it is still the one it was', async () => {
    const dir = temp();
    chmodSync(dir, 0o700);
    const path = join(dir, 'server.sock');
    const server = await listen(path);
    const ino = lstatSync(path).ino;
    removeSocket(path, ino + 1);
    expect(existsSync(path)).toBe(true);
    removeSocket(path, ino);
    expect(existsSync(path)).toBe(false);
    server.close();
  });
});
