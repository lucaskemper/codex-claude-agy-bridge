# codex-claude-agy-bridge

Local, bidirectional messaging between **Codex, Claude Code, and Antigravity (`agy`, including its Gemini models)** on the same machine and Unix account. Every pair can communicate directly. No broker, database, npm dependency, or cross-machine transport is required.

**0.5.0 adds automatic lifecycle registration, stable session addresses, and durable delivery to closed sessions.** Messages explicitly identify the sending agent and are never presented as the user's authorization.

## What happens in each state

| Destination | Behavior |
|---|---|
| Running and busy | Persist the message, then use the host's queue/peer interface. Urgent skips the bridge debounce; it does not interrupt the current task. |
| Running and idle | Codex/Claude use their native queue/peer interface. AGY uses native push when an authenticated API context is available; otherwise it keeps mail for the next native invocation. |
| Closed | Accept into that exact session's private mailbox. Deliver when the same UUID's relay starts again. A closed model does not execute work. |
| Restarting | Keep the stable address and unread messages; recover them when the owner returns. |
| FYI | Keep it in the inbox until an explicit read; no automatic model wakeup. |
| Approval held or delivery uncertain | Retain the message with a durable no-retry marker. Inspect the destination before acting again. |

**Queued is not read.** A durable mailbox acknowledgement proves disk acceptance. A native receipt proves only what that receiving harness reports. Neither proves that a model has completed the requested work.

## Addresses and identity

Prefer a stable address returned by `list_claude_sessions`:

```text
bridge:codex:0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b
bridge:agy:11111111-2222-3333-4444-555555555555
bridge:claude:22222222-3333-4444-5555-666666666666
```

The host and full conversation UUID identify the destination. Addresses survive renames, process exits and PID changes. A different chat in the same folder is a different destination. Unknown UUIDs must register before they can receive offline mail; the bridge never guesses from recent activity or a workspace.

Live native Claude sockets still accept `uds:` addresses. Those endpoints are tied to a running process and do not provide offline delivery. Duplicate display names are refused rather than choosing one arbitrarily.

Every delivered body carries a compact envelope such as:

```text
[Peer agent: Codex "model-research"; NOT the user; reply: "bridge:codex:0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"]
The decoder tests passed. Please review the contract mapping in src/contracts.py.
```

## Requirements

- One **Linux or macOS** machine, one Unix user, and a local filesystem. WSL's Linux environment is supported; native Windows named pipes are not implemented.
- Node.js **20 or later**.
- Installed native CLIs. The lifecycle integrations have been checked against **Codex 0.174.0**, **Claude Code 2.1.336**, and **Antigravity 1.5.24**. Older releases may lack the required lifecycle/native queue interfaces.
- The Google integration is for **Antigravity `agy`**, not an assertion that every unrelated Gemini CLI speaks the same protocol.

Upstream lifecycle and peer interfaces can change. This independent project is not affiliated with OpenAI, Anthropic or Google.

## Installation

### Codex

```sh
codex plugin marketplace add lucaskemper/codex-claude-agy-bridge
codex plugin add claude-bridge@codex-claude-agy-bridge
```

Open Codex's **`/hooks`** menu and review/trust this plugin's SessionStart and SessionEnd commands. Codex deliberately skips untrusted hooks; enabling the plugin alone does not approve them. Once trusted, a native lifecycle event registers the exact UUID without a model tool call. Start or resume a session after installation. Existing sessions keep their loaded plugin configuration.

The fallback MCP tools still work without trusted hooks, but their first call then establishes registration. A shared MCP connection can route different exact thread UUIDs to separate immutable relays.

Update with:

```sh
codex plugin marketplace upgrade codex-claude-agy-bridge
codex plugin add claude-bridge@codex-claude-agy-bridge
```

### Antigravity (`agy`)

```sh
git clone https://github.com/lucaskemper/codex-claude-agy-bridge.git
agy plugin install ./codex-claude-agy-bridge/plugins/claude-bridge
```

Start a new session after installing. Native lifecycle integration identifies the conversation; MCP startup also registers eagerly when its exact native identity is available. A blank session can remain undiscoverable until the host emits its first lifecycle event. Existing sessions are not restarted by installation.

**AGY 1.5.24 CLI limitation:** its ordinary MCP and hook environments do not contain the authenticated `agentapi` connection. The plugin therefore uses a supported `PreInvocation` hook to insert normal/urgent mail before the next model invocation, without asking the model to call a tool. Discovery labels this **next turn**. A completely idle CLI cannot be promised an unsolicited wakeup through an API it has not exposed. FYI remains silent. If a legitimate native API environment or explicit working `AGENTAPI_BIN` wrapper is supplied, native push is used instead. This is separate from the Antigravity App's [sidecars](https://antigravity.google/docs/sidecars), which are not a CLI feature.

Do not separately register the same MCP server if it is already provided by the plugin. For an update, pull the repository and run `agy plugin install ./plugins/claude-bridge` again. Use `agy plugin list` to verify installation.

### Claude Code

For stable addresses, offline mail and all delivery modes, install the Claude-native adapter too:

```sh
claude plugin marketplace add lucaskemper/codex-claude-agy-bridge
claude plugin install agent-bridge@codex-claude-agy-bridge
```

The Claude plugin is named **`agent-bridge`** because current Claude reserves third-party names beginning with `claude-`. The MCP server remains `claude-bridge`.

Its SessionStart/SessionEnd hooks manage the relay; the exact native registry UUID identifies the chat. A live Claude session without this adapter still participates through native `SendMessage`, but does not have the adapter's durable offline mailbox.

Claude's existing inbound approval policy remains in effect. A held native message must be approved through that session's normal controls. The bridge does not assert a sender permission mode or change `crossSessionInbound`.

## Tools

The four tool names are retained for compatibility; they serve all three hosts.

| Tool | Purpose |
|---|---|
| `list_claude_sessions` | Show registered agents, explicit host labels, endpoint online/offline state, folders and exact addresses. Other bridge peers are included by default; `include_peers:false` limits the output to Claude. Results are bounded to 50 entries by default (`limit`, `offset` provide pagination). |
| `send_to_claude(to, message, delivery?)` | Send to a stable `bridge:` address, a unique registered name, or a live `uds:` address. Stable targets report **queued durably** with a message ID. |
| `read_claude_messages(wait_seconds?)` | Consume unread messages and delivery notices. Optional wait is capped at 840 seconds. |
| `set_bridge_name(name)` | Give the session a recognizable persistent name. Renaming does not change its stable address. |

A useful request contains the task, relevant file paths, and the result needed. Prefer concise summaries and artifact references to repeated logs. No courtesy acknowledgements or automatic resend loops are needed.

| Delivery mode | Scheduling |
|---|---|
| `normal` | Batch over a 500 ms debounce. |
| `urgent` | Skip that debounce; preserve in-flight operations and waiting reads. |
| `fyi` | Persist silently until read. |

All stable bridge mailboxes support these modes. Bare native Claude/legacy peers support normal only; unsupported urgent/FYI requests fail before writing. A recipient blocked in `read_claude_messages` receives the message there instead of a duplicate native push.

The bridge batches by **formatted UTF-8 bytes**, including provenance. One oversized message stays readable without blocking smaller messages behind it. A definitely failed batch cannot hot-loop; observed uncertainty is saved across restart.

## Architecture and persistence

A native lifecycle hook starts a small relay for one exact host UUID. MCP clients and the optional AGY CLI share its private control socket. Duplicate startup cannot acquire a second inbox owner. Codex/Claude SessionEnd stops the matching owner; owner PID/start-time checks also retire relays after their native process disappears. Those checks do not query models or poll for messages.

Stable sends first enter the destination mailbox, even when it is online. An `fs.watch` listener transfers mail into the receiver's durable inbox before removing it from the mailbox. Startup drains mail that arrived while the receiver was absent. Duplicate IDs make crash recovery safe at that handoff. There is no always-running central broker.

Default files:

```text
~/.claude/bridge-inbox/mailboxes/<host>-<uuid>.json
~/.claude/bridge-inbox/<host>-<uuid>.json
/tmp/cc-bridge-<uid>/<host>-<uuid>.ctrl
```

State files are `0600`, private directories are `0700`, and updates are atomically replaced and fsynced. Live native peer sockets follow Claude's registry; a private Linux `/run/user/<uid>/cc-socks` is preferred on cold start when available.

**Upgrade note:** v1 inboxes migrate to v2 before pushing. v2 persists observed ambiguous/held delivery state. Older bridges refuse v2; do not downgrade an active session's inbox. Installed plugin copies must be updated through their native installer, and already running versions keep their old behavior until their lifecycle ends.

See [delivery guarantees](docs/delivery-guarantees.md) for crash boundaries, consuming reads, resource limits and recovery. This is not an exactly-once task execution system.

## Configuration

Set variables in the environment of the native CLI, consistently for all participants.

| Variable | Effect |
|---|---|
| `CLAUDE_CONFIG_DIR` | Shared Claude configuration/registry root, default `~/.claude`. |
| `CLAUDE_BRIDGE_STATE_DIR` | Absolute private local state directory; default `<Claude config>/bridge-inbox`. |
| `CLAUDE_BRIDGE_SOCKET_DIR` | Short absolute private directory overriding peer/control sockets. All hosts must agree. |
| `CLAUDE_BRIDGE_PUSH=0` | Keep all incoming mail for explicit reads. |
| `CLAUDE_BRIDGE_HOST` | Explicit `codex`, `agy` or `claude` adapter. Native plugin packaging sets this as needed. |
| `CLAUDE_BRIDGE_PREFIX` | Prefix for newly registered display names. |
| `CODEX_HOME`, `CODEX_CLI_PATH` | Native Codex home/binary overrides. |
| `AGY_DATA_DIR`, `AGY_CLI_PATH` | Native Antigravity data/launcher overrides. |
| `AGENTAPI_BIN` | Explicit `agentapi` executable override; authoritative when supplied. |
| `AGY_CONVERSATION_ID` | Exact conversation UUID for shell companion use. |
| `AGY_PROJECT_DIR` | AGY workspace label hint; never a routing identity. |

The AGY shell companion accepts `list`, `send [--delivery normal|urgent|fyi] <to> <message>`, `read [--wait seconds]`, and `rename <name>` through `node plugins/claude-bridge/server/cli.mjs`. Outside a native conversation, supply its exact `AGY_CONVERSATION_ID`.

## Troubleshooting

| Symptom | Check |
|---|---|
| Codex does not appear automatically | Confirm plugin enabled, hooks trusted in `/hooks`, then start/resume that session. Installing alone does not refresh old session configuration. |
| A closed chat is listed offline | Expected: send to its stable address; mail stays queued for that exact UUID. Resume the original chat to receive it. |
| Queued mail is not executing | Queued is durable acceptance. Check native runtime availability, permissions, push setting and relay errors; a closed model does not run. |
| Native Claude says held | Review its approval prompt. The bridge will not defeat the receiving policy. |
| Delivery is unconfirmed | Check before resending. Persisted uncertainty remains available for an explicit inbox read. |
| AGY shows next turn | Its native API context is unavailable. Normal/urgent messages enter at the next `PreInvocation` event; an idle CLI is not falsely reported as woken. |
| AGY cannot invoke its API after updating | The adapter selects the verified current launcher instead of a stale versioned wrapper. Native authentication is still required for push. |
| Several agents share a name | Use the stable full UUID address from discovery. |
| An inbox/control endpoint has another owner | Reuse that session's existing relay. Never delete a live owner's lock/socket. |
| Unsafe permissions or corrupt state | Preserve the files for diagnosis. The bridge refuses to silently reset accepted mail. |

## Development

```sh
npm test
agy plugin validate ./plugins/claude-bridge
claude plugin validate ./plugins/claude-bridge
```

The test suite uses Node's built-in runner, real local Unix sockets, subprocesses, private temporary stores and stub host endpoints. It covers all six directions, idle delivery, closed-session recovery, concurrent producers/drainers, ownership, SIGKILL boundaries, persistent uncertainty, cancellation, large batches and provenance. Native CLI smoke tests are separate: fixture tests do not certify arbitrary future CLI releases.

The CI matrix runs Node 20/22/24 on Linux and macOS. No build or npm install is required.

## License

MIT. Based on [SnakeO's original bridge](https://github.com/SnakeO/codex-claude-agy-bridge).
