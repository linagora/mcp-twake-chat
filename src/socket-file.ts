/**
 * The Unix socket of the shared mode (MCP_HTTP_SOCKET): it lives in the agent's folder, which only this account may
 * enter (0700, this account's, not a link), so that nobody else can connect to the server nor take its address. A socket
 * left there by a server that died is removed, and only a socket nobody listens on: the store lock is per device and the
 * socket per agent, so after a device change the old device's server may still be on it (it then wins: StoreInUseError,
 * exit 75, and the client waits for it to go).
 */
import { lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import { StoreInUseError } from './store.js';

/** Whether a server listens on the socket: a connection is accepted (a dead server's socket refuses it). */
function listening(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(socket);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
  });
}

export async function prepareSocket(socket: string, uid: number | undefined = process.getuid?.()): Promise<void> {
  const dir = dirname(socket);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const folder = lstatSync(dir);
  if (!folder.isDirectory()) throw new Error(`${dir} is not a folder: the shared mode's socket goes in a private folder`);
  if (uid !== undefined && folder.uid !== uid) throw new Error(`${dir} belongs to another account: the shared mode's socket goes in a folder of this account`);
  if (folder.mode & 0o077) throw new Error(`${dir} is open to other accounts (mode ${(folder.mode & 0o777).toString(8)}): make it 0700`);
  let found;
  try {
    found = lstatSync(socket);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!found.isSocket()) throw new Error(`${socket} exists and is not a socket: nothing was removed`);
  if (await listening(socket)) throw new StoreInUseError(`another mcp-twake-chat listens on ${socket}: it serves this agent until it stops`);
  unlinkSync(socket);
}

/**
 * Removes the socket when it is still the one this server created (same inode). Node unlinks it by path when the server
 * closes; prepareSocket never takes the path of a server that still listens, so that path is still ours then.
 */
export function removeSocket(socket: string, ino: number): void {
  try {
    if (lstatSync(socket).ino === ino) unlinkSync(socket);
  } catch {
    // gone already (Node unlinks a Unix socket when its server closes)
  }
}
