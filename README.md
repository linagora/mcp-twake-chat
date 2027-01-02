# mcp-twake-chat

[![CI](https://github.com/linagora/mcp-twake-chat/actions/workflows/ci.yml/badge.svg)](https://github.com/linagora/mcp-twake-chat/actions/workflows/ci.yml) [![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE) [![Node.js >= 22.13](https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg)](https://nodejs.org/)

**Give your AI assistant secure access to Twake Chat, the Matrix messaging of the [Twake.ai](https://twake.ai) Digital Workplace, end-to-end encrypted rooms included.**

## What is it?

`mcp-twake-chat` is a [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server. MCP is the open standard that lets AI assistants (Claude Desktop, Claude Code, Hermes Agent, Cursor, VS Code and many others) use external tools. This server exposes your chat to the assistant as **26 tools**: rooms, messages, threads, unread messages, mentions, full-text search (encrypted rooms included), people, attachments, drafts and, when you allow it, sending and room management.

It speaks the open [Matrix](https://spec.matrix.org) Client-Server API through [matrix-js-sdk](https://github.com/matrix-org/matrix-js-sdk) and its Rust cryptography, so it reads **end-to-end encrypted** rooms like any Matrix client. It works with Twake Chat and with any Matrix homeserver (Synapse, Conduit…); the Twake-specific extras (company directory, recovery vault) come from the [ToM server](https://github.com/linagora/ToM-Server).

## Part of Twake.ai

[Twake.ai](https://twake.ai) is the truly open source and sovereign Digital Workplace developed by [LINAGORA](https://linagora.com): Twake Mail, Twake Calendar, Twake Drive, Twake Chat, Twake Space and Twake Visio with a single account, hosted in France or on your own infrastructure.

| MCP server | Twake.ai service | Protocol |
|---|---|---|
| [mcp-twake-mail](https://github.com/linagora/mcp-twake-mail) | Twake Mail | JMAP |
| [mcp-twake-dav](https://github.com/linagora/mcp-twake-dav) | Twake Calendar and contacts | CalDAV / CardDAV |
| [mcp-twake-drive](https://github.com/linagora/mcp-twake-drive) | Twake Drive | cozy-stack API |
| **mcp-twake-chat** (this project) | Twake Chat | Matrix |
| [mcp-twake-space](https://github.com/linagora/mcp-twake-space) | Twake Space (team spaces) | Twake Space API |
| [mcp-twake-project](https://github.com/linagora/mcp-twake-project) | Twake Project (projects, boards, tasks) | Twake Project API |

## What it brings

- **Catch up**: "What did I miss on the chat since yesterday? Who mentioned me this week?"
- **Summarise**: "Summarise the project room for the last seven days."
- **Find**: "What did Alice say about the contract?", "Find the messages about the Atlas budget since September", even in end-to-end encrypted rooms that the homeserver cannot search; "Who is Bob Martin, and do we have a direct conversation?"
- **Prepare answers safely**: "Draft a reply to Alice": the draft lands in your private *Drafts* room, never in the conversation.
- **Encrypted rooms**: the server is a real Matrix device of your account, verified by cross-signing, and restores your key backup, so encrypted history is readable as in a new Twake Chat session.
- **One approval for a series of actions**: for three actions or more (several messages, several invitations), the assistant asks you once for the exact list with `approve_batch`. Each approved call then runs without another question, once, within 15 minutes, in the session that approved it; anything else, or anything changed since, asks as usual (see [Approving a series of writes at once](#approving-a-series-of-writes-at-once)).
- **From the command line**: `npx mcp-twake-chat call <tool>` and `npx mcp-twake-chat tools` run every tool from a terminal or a script, with the server's configuration. A write you type in a terminal is approved without a question (`--i` asks first); a write started by an agent is refused, since agents write through their MCP tools, which ask you; without a terminal (cron), a write needs `--yes --as <name>`, for a name you allowed once in a terminal (see [From the command line](#from-the-command-line)).
- **One server for several clients**: in the shared HTTP mode, several clients share one server, and so one device: the server publishes its URL and token in a state file (`MCP_HTTP_STATE_FILE`), and stops on `POST /mcp/shutdown` with its token or once idle (`MCP_HTTP_EXIT_WHEN_IDLE_MS`). mcp-twake-ai runs one Chat server per agent this way (see **Shared mode** under [Other options](#other-options)).
- **Sovereignty**: the server runs next to your assistant and talks directly to your homeserver.

## Features

### 26 MCP tools

| Category | Tools |
|---|---|
| Account | `whoami` (account, device, encryption status) |
| Rooms | `list_rooms` (filters: kind, unread, name), `get_room_info`, `list_room_members` |
| Messages | `get_messages` (dates, pagination, edits applied, attachments described), `get_thread`, `get_unread`, `get_mentions`, `get_received` (what others sent, across rooms and direct messages, for a program that watches for new messages) |
| Search | `search_messages` (full text, encrypted rooms included; filters: room, sender, dates) |
| Invitations | `list_invitations` |
| Attachments | `get_attachment_file` (the file whole, for an assistant that reads it: see [Reading an attachment](#reading-an-attachment)), `download_attachment` (a local copy); both decrypt encrypted files |
| People | `search_users` (company directory), `get_user_profile` |
| Drafts | `create_draft` (private drafts room only) |
| Write ⚠️ | `send_message` (Markdown, replies, threads, mentions), `react`, `edit_message`, `send_file` (encrypted in encrypted rooms) |
| Rooms ⚠️ | `create_room` (private, encrypted by default, or a direct message), `invite_user`, `join_room` (accept an invitation or join a public room) |
| Destructive ⚠️ | `redact_message` (own messages only), `leave_room` |
| Approval | `approve_batch` (one approval for a series of actions, see [below](#approving-a-series-of-writes-at-once)) |

⚠️ = acts in your name, visible to other people. Read tools carry `readOnlyHint`; `create_draft` is closed-world (`openWorldHint: false`); write tools carry `openWorldHint`, and `redact_message` and `leave_room` `destructiveHint`.

**Every action in your name is approved by you first.** Before any ⚠️ tool acts, in a direct message, a group room or a space, the server itself shows you the exact action through MCP elicitation (see [Prior approval](#prior-approval)) and acts only on your explicit OK. Reading, searching, downloading attachments and drafts need no approval.

### Highlights

- **End-to-end encryption**: Rust crypto (WASM) with a persistent store (IndexedDB emulated on SQLite, encrypted with a 32-byte key kept in a `0600` file). On first start the server unlocks your secret storage with your recovery key, imports the cross-signing keys, signs its own device and restores the server key backup; later starts use the local store only.
- **Recovery key**: read from the Twake ToM vault, where Twake Chat stores it (`MATRIX_E2EE_RECOVERY=tom`), or from a file (`key`), or not at all (`off`: only messages received after the first start are readable).
- **One device, one process**: the crypto store is locked by the running process. To share one device between several assistants, run the server once with the **HTTP transport** and point every client to it.
- **Quick restarts**: the server keeps its sync with the homeserver next to the crypto store, and saves it when it stops. A start resumes from it with an incremental sync instead of syncing every room again, and answers once it has caught up (see [SECURITY.md](SECURITY.md) for what this store holds).
- **Unread messages computed like a client**: from your read receipt and read marker, because servers often return no notification count when push rules mute rooms.
- **Mentions in encrypted rooms**: found client-side (`m.mentions`, or your name in the text), which server-side notifications cannot see.
- **New messages for an agent that watches**: `get_received` answers with one list, newest first, where each message has its `id` and an RFC 3339 `sent_at`, so that a program asking every few minutes knows which ones are new, in direct messages too, where nobody mentions you. `kind: "dm"` keeps to direct messages, `unread_only` to what you have not read on any device. An edit does not make a message new: it keeps its date. A message this device cannot decrypt yet is counted, not listed: it comes into the list with its text, once its key has arrived.
- **Rooms by name**: every tool accepts a room id, an alias, a DM partner id or a name, case and accents ignored; ambiguous names return the candidates.
- **No password, no OAuth flow inside**: short-lived access tokens come from an external broker you control.

### Search in encrypted rooms

The homeserver never sees the text of end-to-end encrypted messages, so it cannot search them. Like Element's desktop search, the server keeps a **local full-text index** (SQLite FTS5, built into Node) of the messages it can decrypt: new messages as they arrive, messages read through the tools, and a background backfill of the history (`MATRIX_SEARCH_BACKFILL_DAYS`, one year by default). After a restart it catches up on the messages received in the meantime. `search_messages` combines this index for encrypted rooms with the homeserver search for unencrypted rooms, checks that local hits were not deleted since they were indexed, and reports how complete the index is. The index holds message text in clear: it is stored next to the crypto store with `0600` permissions (see [SECURITY.md](SECURITY.md)), and `MATRIX_SEARCH_INDEX=off` disables it.

### Reading an attachment

`get_attachment_file` gives the file of a message whole, in the answer itself: first its name, type and size, then an embedded MCP resource (`twake-chat://attachments/<event id>/<name>`) with its bytes in base64. A file of an encrypted room is decrypted in memory, and nothing is written to the disk. Your MCP client must know how to read it; when it does not, `download_attachment` saves the file where local tools find it.

A file over 5 MiB is refused before it is read, whatever its message says of its size. `MATRIX_MAX_FILE_MIB` raises this limit up to 20 MiB, for a client that takes larger answers. Base64 makes a file a third larger, and a client disconnects from a stdio server that sends it more than it takes at once: 10 MiB for a client made with the MCP SDK that did not raise this limit itself (a file of about 7.5 MiB), 16 MiB for Claude Code 2.1 (about 12 MiB).

## Requirements

- **Node.js** >= 22.13 (built-in `node:sqlite`)
- A **Matrix account** on Twake Chat or any homeserver; key backup and secret storage set up for encrypted history
- An **MCP client**

## Installation

### Quick start with mcp-twake-ai (recommended)

```bash
npx mcp-twake-ai setup
```

[mcp-twake-ai](https://github.com/linagora/mcp-twake-ai) sets up this server and the other Twake.ai MCP servers for your Twake.ai account: it asks for your email, signs you in at the Twake.ai identity provider (in the browser, or with a code over SSH), and finds the agents on your computer (Claude Code, Hermes, Claude Desktop, Cursor, VS Code) and the services of your account. It then installs pinned versions of the servers, writes their entries in each agent's configuration and checks that each server starts. For any other agent, `mcp-twake-ai export --agent <id>` writes the configuration files.

### Manual installation

**Global install:**

```bash
npm install -g mcp-twake-chat   # or run it on demand: npx -y mcp-twake-chat
mcp-twake-chat check            # verify the configuration
```

**From source:**

```bash
git clone https://github.com/linagora/mcp-twake-chat.git
cd mcp-twake-chat
npm install
npm run build          # then: node build/index.js
```

## Configuration

### Authentication

The server never logs in by itself: it needs a Matrix access token **and the device id it belongs to** (the encryption store is bound to that device).

| Method | Variables |
|---|---|
| **Token command** (recommended) | `MATRIX_USER_ID`, `MATRIX_TOKEN_COMMAND` |
| **Static token** (development) | `MATRIX_USER_ID`, `MATRIX_ACCESS_TOKEN`, `MATRIX_DEVICE_ID` |

`MATRIX_TOKEN_COMMAND` prints `{"access_token": "...", "expires_at": <epoch seconds>, "device_id": "...", "user_id": "..."}` and is run again shortly before expiry. Your broker owns the login and the refresh-token rotation.

For Twake Chat, [mcp-twake-ai](https://github.com/linagora/mcp-twake-ai) is that broker, with one device per agent: `mcp-twake-ai login --chat --agent <id>` signs that agent's device in once (`mcp-twake-ai setup` does it for you), then `MATRIX_TOKEN_COMMAND="/usr/local/bin/mcp-twake-ai token chat --agent <id>"` prints the JSON above for that device. Give the command with an absolute path, as some MCP clients do not see your `PATH`. It runs through the system shell (`sh`, or `cmd.exe` on Windows, where paths go in double quotes).

Any other broker printing this JSON works. With Synapse's SSO, a broker typically:

1. sends the user once to `/_matrix/client/v3/login/sso/redirect/<idp>?redirectUrl=…`;
2. exchanges the returned `loginToken` with `POST /_matrix/client/v3/login` (`type: m.login.token`, `refresh_token: true`, a clear `initial_device_display_name`);
3. refreshes with `POST /_matrix/client/v3/refresh` under a lock and prints the JSON above.

`MATRIX_CREDENTIALS_FILE` points to a file of `KEY=VALUE` lines (`MATRIX_ACCESS_TOKEN=…`, `MATRIX_DEVICE_ID=…`) to keep secrets out of the client configuration.

### Prior approval

With `MATRIX_APPROVAL=elicit` (the default), every write tool sends the MCP client an [elicitation](https://modelcontextprotocol.io/specification/draft/client/elicitation) request before it acts, for instance:

```
Twake Chat: Send a message
As: Jane DOE (@jane:example.com) (your account)
Room: Project X (group room, 12 members, end-to-end encrypted)
In reply to: Bob DURAND, 2026-11-01 18:02: « the contract is ready »
Text: Great news, thanks Bob!

Ref. 3f9a1c · Accept to do it now, refuse to cancel.
```

- The prompt names the room and its kind (direct message, group room, space) with its member count, quotes the message being answered, reacted to, edited or deleted, and shows the exact text, file or invitees.
- Claude Code shows four lines of a request and hides the rest. It gets the same request as a form: the first lines say what is done, and each line that follows is a field already at *yes*, so that you can read everything, in a window of 110 columns or more. Turn one to *no* to refuse the action; to accept it as it is, press ↑ twice from the first field, then Enter.
- The server acts only on *accept*. A refusal, a dismissal, a timeout (`MATRIX_APPROVAL_TIMEOUT_MS`, 10 minutes) or an error sends nothing, and the tool tells the assistant not to retry.
- A client without elicitation support gets an error and nothing is sent. Set `MATRIX_APPROVAL=client` only if your MCP client asks you to confirm every write tool itself.
- `USER_LANGUAGE=fr` writes the prompts in French.
- Over HTTP the server keeps one MCP session per client (`Mcp-Session-Id`), so the prompt sent during a tool call reaches the right client and its answer comes back. Idle sessions are closed after 6 hours; the client then initializes again.

### Other options

| Variable | Description | Default |
|---|---|---|
| `MATRIX_HOMESERVER_URL` | Client-Server API URL | discovered from `https://<server>/.well-known/matrix/client` |
| `TOM_URL` | Twake ToM server (directory, profiles, recovery vault) | discovered (`t.server`, else `m.identity_server`) |
| `MATRIX_E2EE_RECOVERY` | `tom`, `key` (with `MATRIX_RECOVERY_KEY_FILE`) or `off` | `tom` |
| `MATRIX_STORE_DIR` | Private directory of the encrypted crypto store and of the sync kept between starts | `~/.local/share/mcp-twake-chat` |
| `MATRIX_STORE_KEY_FILE` | Key encrypting the crypto store (created on first start, `0600`) | `<store dir>/store.key` |
| `MATRIX_DRAFTS_ROOM_NAME` | Name of the private drafts room | `Drafts` |
| `MATRIX_DOWNLOAD_DIR` | The only folder `download_attachment` writes into (sub-folders allowed with `save_dir`) | `~/Downloads/twake-chat` |
| `MATRIX_UPLOAD_DIR` | The only folder `send_file` reads from: copy a file there before sending it | `MATRIX_DOWNLOAD_DIR` |
| `MATRIX_MAX_FILE_MIB` | The largest file `get_attachment_file` gives, in MiB, from `1` to `20` (see [Reading an attachment](#reading-an-attachment) before raising it) | `5` |
| `MATRIX_APPROVAL` | `elicit`: the server asks you before every action in your name; `client`: your MCP client confirms | `elicit` |
| `MATRIX_APPROVAL_TIMEOUT_MS` | How long an approval prompt waits for your answer | `600000` |
| `USER_LANGUAGE` | Language of the approval prompts, `en` or `fr` | `en` |
| `MATRIX_SEND_SCOPE` | `dm` restricts the write tools (`send_message`, `react`, `edit_message`, `redact_message`, `send_file`) to direct messages: group rooms are refused | `all` |
| `MATRIX_SEARCH_INDEX` | `off` disables the local search index (encrypted rooms are then not searchable) | `on` |
| `MATRIX_SEARCH_BACKFILL_DAYS` | History indexed in the background, in days (`0` = only new messages) | `365` |
| `MCP_TRANSPORT` | `stdio` or `http` | `stdio` |
| `MCP_HTTP_HOST` / `MCP_HTTP_PORT` | HTTP listen address (keep it on loopback); port `0` lets the system pick a free one | `127.0.0.1` / `3995` |
| `MCP_HTTP_TOKEN_FILE` | File holding a bearer token required from HTTP clients | none |
| `MCP_HTTP_STATE_FILE` | Shared mode: once the store is held and the port listens, the server writes this file (mode 600, folder 700) with its pid, URL, bearer token, account and device, and removes it when it stops. Without `MCP_HTTP_TOKEN_FILE` it draws its own token, written into this file only | none |
| `MCP_HTTP_SOCKET` | Shared mode on Linux and macOS: listen on this Unix socket (absolute path, at most 100 bytes) instead of `MCP_HTTP_HOST`/`MCP_HTTP_PORT`. Its folder must be this account's and closed to others (0700); a socket a dead server left there is replaced, anything else there stops the server. Needs `MCP_HTTP_STATE_FILE`; refused on Windows | none |
| `MCP_HTTP_EXIT_WHEN_IDLE_MS` | Stop once no MCP session has been open for this long (a request without a session does not count). In the shared mode, a session whose client closed its event stream without ending it (killed) is closed after 1 minute without a request | none |
| `USER_TIMEZONE` | IANA time zone for displayed and parsed dates | system |
| `LOG_LEVEL` | `debug`, `info`, `warn`, `error` | `info` |

**Shared mode.** This is the mode mcp-twake-ai uses to share one Chat server between the clients of an agent. With `MCP_TRANSPORT=http`, `MCP_HTTP_PORT=0` and `MCP_HTTP_STATE_FILE`, a client reads the state file, checks the server with its token, and joins it. `POST /mcp/shutdown` with the bearer token answers `202` and stops the server as `SIGTERM` does (store closed, state file removed); it exists only with a token, and is refused from another host or from a web page (an `Origin` header). `GET /mcp/proof?nonce=<32 to 128 hex characters>` answers `{"proof": HMAC-SHA256(token, "twake-chat-proof:" + nonce + ":" + port), "pid": …}` (`port`: the port the server listens on) without asking for the token: loopback is shared by every account of the machine, so a client checks that what listens on the port holds the token before it sends it there (same Host and Origin rules). When the device store is already held by another living process, the server exits with code `75` (`EX_TEMPFAIL`): another start won, join it.

On Linux and macOS, mcp-twake-ai 0.5.0 and later run it on a Unix socket (`MCP_HTTP_SOCKET`) in the agent's private folder: no TCP port is opened, and no other account can reach the server or take its address. The state file is then version 2 (`"socket"` gives the path, `"url"` is `http://localhost/mcp`), and the proof is `HMAC-SHA256(token, "twake-chat-proof:" + nonce + ":" + socket path)`. On Windows, it stays on loopback TCP with the proof.

Check a configuration with `mcp-twake-chat check` (`node build/index.js check` from source): it connects, prints the account, device, encryption state and room counts, and exits.

## Use it with your assistant

### Hermes Agent (shared HTTP daemon)

Run the server once (for example as a systemd user service with `MCP_TRANSPORT=http` and `MCP_HTTP_TOKEN_FILE`), put the token in Hermes' `.env` as `TWAKE_CHAT_MCP_TOKEN`, then:

```yaml
mcp_servers:
  twake_chat:
    url: http://127.0.0.1:3995/mcp
    headers:
      Authorization: "Bearer ${TWAKE_CHAT_MCP_TOKEN}"
    timeout: 420            # longer than the approval wait
    elicitation:
      enabled: true
      timeout: 300
```

Hermes shows the approval prompts in the desktop app, the terminal or on your messaging platform, and declines them where nobody can answer (cron jobs, one-shot queries). Start the daemon with `MATRIX_APPROVAL_TIMEOUT_MS=330000` so that it waits a little longer than Hermes. For an assistant that must never act in your name, keep drafts only:

```yaml
    tools:
      exclude: [send_message, react, edit_message, redact_message, send_file, join_room, leave_room, create_room, invite_user]
```

### Claude Code / Claude Desktop (stdio)

```bash
claude mcp add twake-chat --scope user \
  -e MATRIX_USER_ID=@jane:example.com \
  -e "MATRIX_TOKEN_COMMAND=/usr/local/bin/mcp-twake-ai token chat --agent claude-code" \
  -- npx -y mcp-twake-chat
```

From source, end the command with `-- node /path/to/mcp-twake-chat/build/index.js` instead.

Do not configure the same device in two clients at once in stdio mode: the second one is refused by the store lock. Use the HTTP daemon instead, or give each client its own device (`mcp-twake-ai login --chat --agent <id>`).

## From the command line

Every tool of this server can be called from a terminal or a script, with the same configuration (`MATRIX_*` variables) as the server:

```sh
npx mcp-twake-chat tools                      # one line per tool
npx mcp-twake-chat call list_rooms
npx mcp-twake-chat call send_message --json @message.json
```

- `--arg key=value` is converted to the type the tool gives `key`; `--json` takes the whole arguments object (`@file`, or `-` for stdin). The result goes to stdout (`--json-output` for the raw result), everything else to stderr.
- Exit codes: 0 done, 1 the tool answered with an error, 2 wrong command or argument, 3 a write was not approved, 4 the server could not be reached.
- **Writes:** typed by you in a terminal, a write is approved without a question (`--i` asks first). Started by an agent (`CLAUDECODE` or `HERMES_HOME` set), a write is refused: agents write through their MCP tools, which ask you. Without a terminal (cron), a write is refused unless it passes `--yes --as <name>` for a name you allowed once, in a terminal, with `npx mcp-twake-chat allow-unattended <name>`. The allowed names are shared by the six Twake.ai servers, in `~/.config/twake-ai/cli.json` (`%USERPROFILE%\AppData\Roaming\twake-ai\cli.json` on Windows).
- These rules stop an agent that follows instructions; they cannot stop a program that hides that it is an agent, or rewrites `cli.json`, under your account.
- While another mcp-twake-chat uses the same device, `call` cannot open its store: use `npx mcp-twake-ai call chat …`, which goes through the running server, or point `TWAKE_MCP_CLI_SERVER` at it.
- With [mcp-twake-ai](https://github.com/linagora/mcp-twake-ai), `npx mcp-twake-ai call chat …` does the same with your Twake.ai sign-in.

## Approving a series of writes at once

For three actions or more (several messages, several invitations), an agent asks you once for the whole list with `approve_batch`: what they all share comes first, then what each one does. In Claude Code, each action has its own *yes* or *no*: you can refuse some of them and approve the others.

```
Twake Chat: Send a message (3 times)
As: Jane DOE (@jane:example.com) (your account)
Each one runs only as listed, once, within 15 minutes.
❯ 1. Bob DURAND:   Yes
                   Room: Bob DURAND (direct message, end-to-end encrypted) ·
  1. 2/2:          Yes
                   @bob:example.com │ Text: Hello Bob, the demo is at 10.
  2. Chloé PETIT:  Yes
                   Room: Chloé PETIT (direct message, end-to-end encrypted) ·
  2. 2/2:          Yes
                   @chloe:example.com │ Text: Hello Chloé, the contract is ready.
  3. Project X:    No
                   Room: Project X (group room, 12 members, end-to-end encrypted)
  3. 2/2:          Yes
                   │ Text: The minutes are online.
```

- An action on several lines is refused as soon as one of them is at *no*.
- Each call that then carries the `batchId` and matches an approved action exactly runs without another question, once, within 15 minutes. A call that is not in the list, or whose own approval text changed since you approved, asks as usual.
- An action too long to be read in a list (over 1,800 characters of its own) is left out, and asks on its own. A list holds 50 actions, or 12,000 characters: the agent asks again for the rest.
- A list with an action that cannot be done (a wrong argument, a room that does not exist) is refused before you are asked, and the agent told why.
- A batch belongs to the session that approved it (over HTTP, one session), and is forgotten when that session ends. With `MATRIX_APPROVAL=client`, there is no batch.

## Recommended safe configuration

- Keep `MATRIX_APPROVAL=elicit` (the default): every action in your name waits for your OK on the exact room and text, whatever the assistant decides. For an assistant that must never act in your name, exclude the write tools (drafts only, example above). `MATRIX_SEND_SCOPE=dm` additionally keeps it out of group rooms.
- Chat messages are written by other people, possibly from other servers through federation: treat them as untrusted input (prompt injection). The tool descriptions say so to the model.
- The access token gives access to your whole history once the recovery key is fetched from the ToM vault: protect the broker's files (`0600`), never log tokens, and revoke the device from Twake Chat's session list if in doubt.
- Keep the HTTP transport on loopback with a bearer token.

See [SECURITY.md](SECURITY.md).

## Usage examples

- "What's unread on the chat? Summarise by room."
- "Who mentioned me since Friday?"
- "Read the last 50 messages of the Atlas project room and list the decisions."
- "Find Bob Martin in the directory."
- "Draft an answer to Alice proposing Tuesday at 10."
- "Download the PDF Bob posted in the Atlas room and summarise it."
- "Search the chat for what was said about the Atlas budget since September."
- "Do I have pending invitations?"

## Troubleshooting

| Symptom | Fix |
|---|---|
| `already used by process N` (exit code 75) | Another server holds this device: stop it, or connect to it over HTTP. |
| `Not done: this MCP client cannot ask the user for approval` | Your MCP client does not support elicitation: use one that does, or `MATRIX_APPROVAL=client` if it confirms writes itself. |
| `Not done: no answer to the approval request` | The prompt timed out or nobody could answer (cron, one-shot query): nothing was sent. |
| `token command JSON has no device_id` | The broker must print the device id that owns the token. |
| `[encrypted message: no key on this device (…)]` | The room key is in no backup you can open (messages older than your key backup, or never backed up). A new Twake Chat session has the same limit. |
| `encryption bootstrap incomplete` in the logs | No recovery key in the ToM vault, or it does not unlock the secret storage: use `MATRIX_E2EE_RECOVERY=key`. |
| `cannot discover the homeserver` | Set `MATRIX_HOMESERVER_URL`. |
| `the sync store … cannot be read` in the logs | Nothing to do: that start synced every room, and the next one starts a new store. If `the sync store … cannot be removed` follows, delete the file it names while the server is stopped. |
| `search_messages` says the index is still indexing | The background backfill of the history is running (see `search index ready` in the logs); recent messages are already searchable. |
| An old encrypted message is not found | It could not be decrypted when indexed (no key in your backup), or it is older than `MATRIX_SEARCH_BACKFILL_DAYS`. |

## Development

```bash
npm install
npm run build
npm test          # Vitest, no real server needed
node build/index.js check
node scripts/smoke.mjs   # live read-only tour of the tools against your account (counts only)
LIVE_ROOM='!room:server' node scripts/live-write.mjs    # write tools, only in a private room where you are alone
LIVE_ROOM='!room:server' node scripts/live-search.mjs   # search, invitations, create and leave a throwaway room
```

## Contributing

Contributions are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md). Release notes are in [CHANGELOG.md](CHANGELOG.md).

## License

Licensed under the **GNU Affero General Public License v3.0** ([AGPL-3.0](LICENSE)).

Copyright © 2026 [LINAGORA](https://linagora.com)
