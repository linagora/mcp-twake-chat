/** The socket of the shared mode lives in a folder only this account can enter; a socket left by a dead server goes. */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { prepareSocket, removeSocket } from '../src/socket-file.js';
import { StoreInUseError } from '../src/store.js';

// short paths: a socket path must stay under 100 bytes, and macOS's tmpdir() is long
const temp = () => mkdtempSync('/tmp/chat-sock-');
const listen = (path: string) => new Promise<Server>((resolve) => { const s = createServer(); s.listen(path, () => resolve(s)); });

describe.skipIf(process.platform === 'win32')('prepareSocket', () => {
  it('creates the folder 0700 and leaves nothing in it', async () => {
    const dir = join(temp(), 'agent');
    await prepareSocket(join(dir, 'server.sock'));
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    expect(existsSync(join(dir, 'server.sock'))).toBe(false);
  });

  it('refuses a folder other accounts can enter', async () => {
    const dir = temp();
    chmodSync(dir, 0o755);
    await expect(prepareSocket(join(dir, 'server.sock'))).rejects.toThrow(/open to other accounts/);
  });

  it('refuses a folder of another account', async () => {
    const dir = temp();
    chmodSync(dir, 0o700);
    await expect(prepareSocket(join(dir, 'server.sock'), lstatSync(dir).uid + 1)).rejects.toThrow(/another account/);
  });

  it('refuses a symbolic link in place of the folder', async () => {
    const root = temp();
    mkdirSync(join(root, 'real'), { mode: 0o700 });
    symlinkSync(join(root, 'real'), join(root, 'agent'));
    await expect(prepareSocket(join(root, 'agent', 'server.sock'))).rejects.toThrow(/not a folder/);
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
    await prepareSocket(path);
    expect(existsSync(path)).toBe(false);
  });

  it("leaves a living server's socket alone, and says the store is in use", async () => {
    // the store lock is per device, the socket per agent: after a device change, the old device's server may still be on it
    const dir = temp();
    chmodSync(dir, 0o700);
    const path = join(dir, 'server.sock');
    const living = await listen(path);
    await expect(prepareSocket(path)).rejects.toThrow(StoreInUseError);
    expect(lstatSync(path).isSocket()).toBe(true);
    living.close();
  });

  it('removes nothing that is not a socket', async () => {
    const dir = temp();
    chmodSync(dir, 0o700);
    const path = join(dir, 'server.sock');
    writeFileSync(path, 'keep me');
    await expect(prepareSocket(path)).rejects.toThrow(/not a socket: nothing was removed/);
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
