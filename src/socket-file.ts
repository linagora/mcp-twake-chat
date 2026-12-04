/**
 * The Unix socket of the shared mode (MCP_HTTP_SOCKET): it lives in the agent's folder, which only this account may
 * enter (0700, this account's, not a link), so that nobody else can connect to the server nor take its address. A socket
 * left there by a server that died is removed, and only a socket: this runs once the store lock is held, so no living
 * server of this device uses it.
 */
import { lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';

export function prepareSocket(socket: string, uid: number | undefined = process.getuid?.()): void {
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
  unlinkSync(socket);
}

/** Removes the socket when it is still the one this server created (same inode): never a newer server's. */
export function removeSocket(socket: string, ino: number): void {
  try {
    if (lstatSync(socket).ino === ino) unlinkSync(socket);
  } catch {
    // gone already (Node unlinks a Unix socket when its server closes)
  }
}
