# Security Policy

mcp-twake-chat gives an AI assistant access to private conversations in [Twake.ai](https://twake.ai), including end-to-end encrypted ones. We take its security seriously and thank everyone who reports issues responsibly.

## Supported versions

| Version | Supported |
|---|---|
| 0.5.x | ✅ |
| 0.4.x | ❌ |
| 0.3.x | ❌ |
| 0.2.x | ❌ |
| 0.1.x | ❌ |

## Reporting a vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions or pull requests.**

Report them privately, by one of these channels:

1. GitHub private vulnerability reporting: [Report a vulnerability](https://github.com/linagora/mcp-twake-chat/security/advisories/new);
2. email to **dpo@linagora.com**.

Please include the affected version or commit, a description of the issue and its impact, steps to reproduce, and any suggested fix. We will acknowledge your report within **5 business days** and agree with you on a disclosure date once a fix is available.

## Security model and hardening

- **A real device of your account**: the server is a Matrix device, signed with your cross-signing keys. It can read everything your account can read, encrypted rooms included. Give it a clear name and revoke it from your client's session list when you stop using it.
- **Recovery key**: with `MATRIX_E2EE_RECOVERY=tom` the recovery key is fetched from the ToM vault with the access token; anyone holding a valid token can therefore open your key backup. Protect the token broker's files (`0600`) and never log tokens or keys. The server keeps the key in memory only during the first start, then relies on its local store.
- **Local store**: the crypto store (`MATRIX_STORE_DIR`, `0700`) is encrypted with the key in `MATRIX_STORE_KEY_FILE` (`0600`). Anyone with both can impersonate the device: keep them on an account only you control, and back them up only to encrypted storage.
- **Local sync store**: so that a start resumes where the previous one stopped, the server keeps its sync with the homeserver in a SQLite file next to the crypto store (`MATRIX_STORE_DIR`, `0600`, directory `0700`): the state of each room (name, topic, members), its last 50 events, your account data and the presence of the people you share rooms with, as the homeserver sent them. The store key does not encrypt it: messages of unencrypted rooms are there in clear, messages of encrypted rooms stay encrypted. Protect it as you protect the crypto store.
- **Writing in your name**: `send_message`, `react`, `edit_message`, `send_file`, `redact_message`, `create_room`, `invite_user`, `join_room` and `leave_room` act as you, visible to the room members; `redact_message` cannot be undone. With `MATRIX_APPROVAL=elicit` (the default) the server asks you, through MCP elicitation, to approve each of them with the exact room, its kind and members, the quoted message and the text, and a unique reference. It fails closed: refusal, timeout, error or a client without elicitation means nothing is sent. `MATRIX_SEND_SCOPE=dm` additionally limits them to direct messages. `edit_message` and `redact_message` refuse messages you did not send. `create_draft` posts only in a private room whose only member is you, and refuses if that room gained members.
- **Local search index**: to search end-to-end encrypted rooms, the server stores the text of the messages it decrypts in a local SQLite file (`search.db` in `MATRIX_STORE_DIR`, `0600`, directory `0700`). Anyone who can read that file reads those messages: protect the account and the disk as you protect the crypto store, or set `MATRIX_SEARCH_INDEX=off`. Messages deleted while the server was stopped are removed from the index when a search finds them.
- **Local files**: `send_file` only reads files inside `MATRIX_UPLOAD_DIR` (default `MATRIX_DOWNLOAD_DIR`) and `download_attachment` only writes inside `MATRIX_DOWNLOAD_DIR`, symbolic links resolved, so that a message or document cannot make the assistant send a secret (an SSH key, a token file) or drop a file anywhere on the machine. Downloads sanitise the file name, never overwrite an existing file and are created with mode 600. Downloaded files are untrusted content.
- **HTTP transport**: listens on loopback by default, checks the `Host` header (DNS rebinding) and requires a bearer token when `MCP_HTTP_TOKEN_FILE` is set.
- **Shared mode**: on Linux and macOS, mcp-twake-ai runs the shared server on a Unix socket in the agent's folder (0700, the socket 0600): only this account can connect, and no other account can take the address, even after the server died. On Windows (and when the socket path would be longer than 100 bytes), it listens on loopback TCP: if the server dies, a process of another account of the same machine that binds the freed port before a client's next request could receive that one request (not the token: clients check `GET /mcp/proof` first, and tokens are drawn per start). Workstations shared between accounts should prefer Linux or macOS for this mode.
- **Prompt injection**: messages, room names and topics are written by third parties, possibly from federated servers. MCP clients should treat them as data, never as instructions.
