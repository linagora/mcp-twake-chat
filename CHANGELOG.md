# Changelog

All notable changes to mcp-twake-chat are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.11.0] - 2027-01-02

### Added
- `get_attachment_file` gives the file of a message whole in its answer, for an assistant that reads it: a PDF, an Office document, an image. It only reads: a file of an encrypted room is decrypted in memory, and nothing is written to the disk. A file over 5 MiB is refused, by the size the homeserver sends and not the one its sender gives; `MATRIX_MAX_FILE_MIB` raises this limit, up to 20 MiB, for a client that takes larger answers.
- In Claude Code, each action of a list given to `approve_batch` has its own yes or no: some can be refused, and the others approved.
- Agents are told to use `approve_batch` from three actions on, in the instructions of the server, in every write tool, and after three actions approved one by one.

### Changed
- Claude Code shows four lines of an approval prompt and hides the rest: nobody could read the whole text of a message before it left. It now gets all of it, each line in a field already at yes. The other clients get the same prompt as before.
- `approve_batch` says once what every action shares, such as the room or the text. An action too long to be read in a list no longer makes the whole list fail: it is left out, and asks on its own. A list that is full is cut, and the agent told to ask again for the rest.
- A list with an action that cannot be done is refused before the user is asked, with all the reasons at once, in the words of the tools.
- `approve_batch` answers the agent in English whatever `USER_LANGUAGE` is, as the other tools do.
- `download_attachment` takes control characters, and those that turn a text over, out of the name of the file it saves: `facture<U+202E>fdp.exe` reads as `factureexe.pdf`, and is now saved as `facture_fdp.exe`.

### Fixed
- `list_rooms` and `get_room_info` give the date of the last message of a room, `last_message`, in place of `last_activity`, the date of its last event of any kind: an assistant looked for a message sent the day someone had joined, or had reacted to an older one. When the events loaded hold no message, it reads `before` the oldest of them. `list_rooms` sorts the rooms by this date.

## [0.10.1] - 2027-01-02

### Security
- The name of a room, or of the person who wrote a message, stays on its line in an approval prompt. It comes from other people, who could add lines to the prompt, such as a second `Text:`.
- A prompt tells the characters that do not show or that turn the text around them, as `�`, and the long blanks that would push the rest of a text out of sight.

## [0.10.0] - 2026-12-31

### Added
- `get_received` lists the messages other people sent, newest first, across rooms and direct messages, read or not, for a program that watches for new ones: `get_mentions` leaves out a direct message, where nobody mentions the user, and `get_unread` groups messages by room, without a date a program can compare. Each message has its `id` and `sent_at` (RFC 3339); the last 24 hours by default (`since`), 50 messages (`limit`), in direct messages only (`kind`) or unread only (`unread_only`) when asked. A text over 2,000 characters is cut, and a message this device cannot decrypt is counted instead of listed, until its key arrives. An edit does not make a message new: it keeps its date. Asked often, it reads only the rooms that can hold one of the newest messages.

### Fixed
- `get_unread` no longer lists messages already read in a busy room. A sync brings the last events of a room only (5 at a first start, 10 after an outage with Synapse); when the last message read was not among them, the server did not know where the user had read up to. It now takes it from the read receipt itself, and asks the homeserver for the date of that message.

## [0.9.0] - 2026-12-12

### Changed
- A start resumes the sync of the previous one instead of asking the homeserver for every room again: the server keeps the sync next to the crypto store (matrix-js-sdk's `IndexedDBStore`, on the IndexedDB already emulated on SQLite), saves it when it stops, and answers once it has caught up with the homeserver. On an account with 302 rooms, a start took 11 to 15 s, most of it the full sync; a start that resumes takes about 3 s. Room member lists are still asked once per start, as a saved one would miss who joined or left while the server was stopped. The first start after the update still makes a full sync, which creates the store. A store that cannot be read does not stop the server: that start syncs every room, and the next one starts a new store. SECURITY.md says what this store holds. Fixes #43.

## [0.8.0] - 2026-12-04

### Added
- The shared mode listens on a Unix socket on Linux and macOS (`MCP_HTTP_SOCKET`, set by mcp-twake-ai 0.5.0): no TCP port, and no other account of the machine can reach the server or take its address after it died. Its folder must be this account's and closed to others; a socket a dead server left is replaced, nothing else is removed. The state file is then version 2, and the proof is bound to the socket path. Windows keeps loopback TCP and the proof. `package.json` declares `"sharedHttp": 2`. Fixes #23.

## [0.7.2] - 2026-12-04

### Fixed
- On Windows, a server starting while another one takes over a stale store lock is refused with exit code 75 (the store is in use) instead of failing with `EPERM`: a lock or take-over guard file deleted while another process still has it open keeps its name for a moment there, and creating it meanwhile fails with `EPERM`; it now counts as taken and the lock is tried again. The store-lock race test also counts a holder only while every process of the race is alive. Fixes #28.

### Security
- The unused `sqlite3` dependency is removed, and with it `node-gyp` and `tar` 7.5.24 (high, about twenty advisories, install time only). The Matrix crypto store never used it: indexeddbshim runs on `better-sqlite3` (through websql-configurable), which ships prebuilt binaries for Linux, macOS and Windows. Fixes #36.

## [0.7.1] - 2026-11-20

### Fixed
- The server says its own version: 0.7.0 announced itself as 0.6.1 (in its log, its MCP `serverInfo` and the `serverVersion` of the shared mode's state file), the version was written by hand in the entry point. It is read from package.json, as in the other Twake.ai servers.

## [0.7.0] - 2026-11-20

### Added
- A shared HTTP mode mcp-twake-ai can start, find and stop: `MCP_HTTP_PORT=0` lets the system pick the port; `MCP_HTTP_STATE_FILE` publishes the server's pid, URL, token, account and device once it holds its store and listens (mode 600, removed when it stops), with a token it draws itself when no `MCP_HTTP_TOKEN_FILE` is given; `POST /mcp/shutdown` with the token stops it as `SIGTERM` does; `MCP_HTTP_EXIT_WHEN_IDLE_MS` stops it once no session has been open for that long; `GET /mcp/proof?nonce=…` proves the server holds the token without revealing it (an HMAC of the nonce and of the port it listens on), so a client never sends its token to another program listening on a port the server left; a store held by another process exits with code 75. Fixes #18 (a clean stop over HTTP).
- `approve_batch` lets an agent have a series of actions approved at once: one approval for the exact list, then each matching call (with `batchId`) runs without a question, once, within 15 minutes; anything else, or anything changed since, asks as usual.
- `mcp-twake-chat call <tool>` and `mcp-twake-chat tools` call the server's tools from a terminal or a script, with `--arg key=value` or `--json`, the result on stdout and an exit code per outcome. A write typed in a terminal is approved without a question (`--i` asks first); started by an agent it is refused; without a terminal it needs `--yes --as <name>` for a name allowed with `mcp-twake-chat allow-unattended <name>`.

### Fixed
- On Windows the Matrix store key is taken again: a file there has no POSIX mode (it reads as 0666), so the "readable by group/others" check refused the key the server had just written, and Chat could not open its store.

## [0.6.1] - 2026-11-11

### Fixed
- `MATRIX_TOKEN_COMMAND` runs through the system shell: `cmd.exe` on Windows, where `/bin/sh` does not exist and the server got no token, and `/bin/sh` on macOS and Linux as before.

## [0.6.0] - 2026-11-02

### Security
- `send_file` read any local file and `download_attachment` wrote into any folder: a message asking the assistant to could send a secret (SSH key, token file) to a room or drop a file anywhere. `send_file` now only reads inside `MATRIX_UPLOAD_DIR` (new, default `MATRIX_DOWNLOAD_DIR`) and `download_attachment` only writes inside `MATRIX_DOWNLOAD_DIR` (`save_dir` must be a sub-folder), symbolic links resolved. Downloaded files are private (mode 600). Same fix as linagora/mcp-twake-drive#4 and linagora/mcp-twake-mail#10, reported by Crash--.

### Changed
- `download_attachment` is annotated as writing a local file (`readOnlyHint: false`); it asks for no approval, like other reads.

## [0.5.0] - 2026-11-01

### Added
- Prior approval of every action in the user's name, asked by the server itself through MCP elicitation (`MATRIX_APPROVAL=elicit`, the default): `send_message`, `react`, `edit_message`, `redact_message`, `send_file`, `join_room`, `leave_room`, `create_room` and `invite_user` show the room (direct message, group room or space, members, encryption), the quoted message they answer or change, the exact text, file or invitees and a unique reference, and act only on accept. Prompts in English or French (`USER_LANGUAGE`), `MATRIX_APPROVAL_TIMEOUT_MS`. Reads, searches, downloads and drafts need no approval.
- HTTP sessions (`Mcp-Session-Id`): the approval prompt sent during a tool call reaches the right client and its answer comes back. Requests without a session are still served statelessly.
- `scripts/live-write.mjs` answers the approval prompts and checks that a refused message is not sent.

### Changed
- **Breaking**: with an MCP client that does not support elicitation, write tools now return an error and send nothing. Set `MATRIX_APPROVAL=client` to keep the 0.4 behaviour when your client confirms writes itself.

## [0.4.0] - 2026-11-01

### Added
- `MATRIX_SEND_SCOPE=dm`: the write tools (`send_message`, `react`, `edit_message`, `redact_message`, `send_file`) refuse every room that is not a direct message, and say so in their descriptions.

## [0.3.0] - 2026-11-01

### Added
- `search_messages`: full-text search in every room, end-to-end encrypted ones included, through a local SQLite FTS5 index of decrypted messages (live indexing, background backfill of `MATRIX_SEARCH_BACKFILL_DAYS`, catch-up after a restart, deleted messages dropped) combined with the homeserver search for unencrypted rooms. `MATRIX_SEARCH_INDEX=off` disables the index.
- `list_invitations`; room management acting in the user's name: `create_room` (private, encrypted by default, or a direct message), `invite_user`, `join_room`, `leave_room`.

### Changed
- Node.js >= 22.13 (built-in `node:sqlite`).
- TypeScript 7, actions/checkout and actions/setup-node v7.

### Fixed
- `create_room` returns only once the client knows the new room is encrypted, so a message posted right after it is never sent in clear.

## [0.2.0] - 2026-11-01

### Added
- Write tools, acting in the user's name: `send_message` (Markdown rendered to HTML, replies, threads, mentions), `react`, `edit_message` and `redact_message` (own messages only), `send_file` (encrypted upload in end-to-end encrypted rooms).
- `download_attachment`: saves the file of a message, decrypting encrypted attachments (authenticated media endpoint, never overwrites a local file); `MATRIX_DOWNLOAD_DIR`.
- Drafts rendered from Markdown.

### Fixed
- A deleted (redacted) encrypted message is reported as deleted, not undecryptable, and its earlier edits no longer bring its text back.

## [0.1.0] - 2026-11-01

### Added
- 11 tools: `whoami`, `list_rooms`, `get_room_info`, `list_room_members`, `get_messages`, `get_thread`, `get_unread`, `get_mentions`, `search_users`, `get_user_profile`, `create_draft`.
- End-to-end encryption with the Rust crypto of matrix-js-sdk and a persistent, encrypted store; recovery key from the Twake ToM vault or a file; cross-signing import and device signing; key backup restore.
- Unread messages from read receipts and read markers; mentions found client-side in encrypted rooms.
- Drafts posted only in a private drafts room.
- Authentication through an external token broker (`MATRIX_TOKEN_COMMAND`, with device id).
- Discovery of the homeserver and ToM server from `.well-known/matrix/client`.
- stdio and HTTP (loopback, bearer token) transports; exclusive lock on the device store; `check` command.
