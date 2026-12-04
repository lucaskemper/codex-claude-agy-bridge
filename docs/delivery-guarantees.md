# Delivery guarantees, session lifecycle and recovery

The bridge connects Claude Code, Codex and Antigravity on one machine under one Unix user. A relay serves one exact native UUID. Several MCP connections can share that relay; a shared Codex MCP transport routes other UUIDs to separate relays. There is no database or central broker.

## Identity and discovery

A stable address is `bridge:<claude|codex|agy>:<full UUID>`. Lifecycle input, exact native registry metadata, exact Codex tool metadata, or Antigravity's owned presence descriptor establishes identity. Conflicting supplied identities fail. Folder names, recent logs, latest conversations and shortened UUIDs never establish routing authority.

Codex/Claude command hooks run on SessionStart and SessionEnd. Codex requires native hook trust before automatic registration; the bridge does not approve its own hooks. Antigravity uses SessionStart and PreInvocation. On CLI 1.5.24, standard hooks/MCP lack authenticated API context, so normal/urgent mail enters the next invocation through the supported hook output. The listing explicitly labels this next-turn mode. Native push is used only with a legitimate API environment or an explicit wrapper. No claim is made that next-turn delivery wakes a fully idle CLI. Registration itself calls no model. Existing sessions can retain old installed code until their normal lifecycle reloads it.

Each native registry record is checked for local ownership, file type, permissions, PID/start-time agreement and PID namespace where supplied. Native Claude's group-writable record format is accepted only inside an owned private registry directory. The model-facing listing explicitly identifies host type. `online` means the bridge endpoint is online, not that its model is currently generating; `offline` identifies a registered stable mailbox without a live relay.

Native `uds:` endpoints are live-process addresses. They remain supported for compatibility but cannot provide offline delivery. A bare native Claude process without the Claude adapter has no durable bridge mailbox. A fresh unknown UUID cannot silently create a target mailbox during a send.

## Two durable stages

Stable sends always enter the target mailbox, whether or not its relay currently runs:

1. The sender obtains a short mailbox transaction lock, validates the exact registered identity, saves the message and deduplication receipt, then fsyncs and atomically replaces the snapshot.
2. Only after that commit does the tool report **queued durably**.
3. The receiver watches the mailbox directory for changes. Watching begins before its startup drain, so a send racing startup is recovered. Each transfer persists into the receiver inbox before removing the mailbox entry.
4. Automatic native pushes run serially. Their inbox entries remain pending until the native operation reports success and completion is committed. FYI entries never enter automatic pushes.

Mailbox and inbox stores have separate locks: a sender never writes through the receiver's lifetime inbox lock. A crash after inbox acceptance but before mailbox removal replays the same `(sender address, message ID)`; inbox deduplication suppresses a second entry.

The same sender UUID keeps its stable reply identity after PID changes. Native wire receipts still use the sender's UDS endpoint, because Claude's native protocol requires sockets. Incoming bridge provenance is derived from matching registry data when available; standalone native sender addresses remain their native endpoints.

## States and acknowledgement boundaries

| State/result | What is established | What is not established |
|---|---|---|
| `queued` | Stable destination mailbox committed the message to local durable state. | The native runtime may be closed; no reading or execution is implied. |
| `delivered` | A correlated native receipt accepted the exact outgoing message ID. Updated bridge receivers issue it only after synchronous durable acceptance. | A model need not have read, understood or acted on the message. |
| `held` | Native Claude says its approval gate holds the message. | The user has not approved it through the bridge. |
| `refused` | Native receiver supplied a negative receipt. | No success is claimed. |
| `unconfirmed` | A write or native operation may have taken effect without conclusive acknowledgement. | Retrying is not known to be safe. |
| Failure before write/acceptance | No bridge acceptance was reported. | Correct the stated problem before retrying. |

Native Claude's SDK/stream-JSON interface can wake on an incoming message without emitting a correlated receipt. That remains **unconfirmed**, even when the transport write succeeded. It must not be rewritten as delivered.

Closed mailboxes retain messages for the original UUID. Starting a new chat in the same project does not inherit them. Codex's native queue can also persist an exact thread's input while its app-server is closed, provided that thread has a native rollout; the bridge does not claim that queuing starts an offline model. No host is forcibly resumed and no existing research turn is interrupted.

## Uncertain delivery and restart

An observed uncertain host outcome is persisted using inbox snapshot version 2. A held native message, a timed-out host operation, or a successful host operation followed by failed completion persistence remains readable with a warning and is excluded from automatic retries, including after restart. Fresh messages can continue past it.

The uncertain flag's space is reserved on initial acceptance, so a full snapshot can still mark existing messages uncertain. If disk failure prevents that update, the bridge keeps in-memory suppression, reports that restart may replay the message, and retries only the state commit on a later save or clean close.

There is still an unavoidable crash boundary: the native host can accept a message immediately before the bridge crashes, before its outcome or completion reaches disk. Recovery can then repeat that pending push. The native APIs do not supply a shared atomic transaction with the bridge. This is not exactly-once execution.

Version 1 inboxes migrate to version 2 before any automatic push. Older bridge versions reject version 2 instead of ignoring its no-retry state. Preserve a backup before a planned downgrade; never delete accepted state to force startup.

## Reads, cancellation and bounded batches

`read_claude_messages` and AGY next-turn hook delivery are **consuming reads**. Hook delivery consumes only a bounded normal/urgent batch, excluding FYI, uncertain and in-flight messages. Native hook output carries the same sender provenance and is not user authorization.

A consuming read commits removal when producing the tool response. A crash or disconnect after commit but before the client observes the response can lose that response; there is no second client acknowledgement. Cancellation noticed before consumption leaves messages pending. Control-client disconnection aborts a waiting read.

An in-flight automatic push reserves its messages; a concurrent read cannot consume the same batch. A waiting read takes precedence over automatic pushing. FYI may be returned to an already waiting explicit read but does not start a native turn on its own.

Batches are limited by the complete formatted UTF-8 payload, including sender headers. Each host command handles one batch. Splitting inside a host command would risk replaying already accepted chunks after partial failure, so batching is done before reserving messages. Individually oversized messages remain readable; later eligible messages continue. Definite failures cannot hot-loop while later batches drain. Only a genuinely new eligible arrival permits another definite attempt in the running process.

## Ownership and lifecycle

Private control endpoints use full host/UUID names. An owner lock spans stale-socket inspection, binding and cleanup; PID plus process start identifies ownership. Concurrent starters either share the existing session endpoint or fail without deleting it. Inode comparisons keep an exiting owner from unlinking a replacement socket.

An ownership election can safely reject all simultaneous contenders. The lifecycle starter retries that specific completed contention exit with bounded jitter before any user operation is sent. Other startup failures, including corrupt state, remain terminal. A startup retry never resends a message.

Lifecycle attach validates identity. A relay belonging to another still-live native process is not taken over. Replacing a relay whose owner is proven dead/reused requires matching the old owner generation. SessionEnd cannot stop a newer owner's relay. Relays with a native owner also check that PID/start every 15 seconds, solely for lifecycle cleanup; message delivery is filesystem-event-driven and never polls a model.

A proxy can resolve a replacement control endpoint before sending a new operation. It never automatically repeats an operation after a write attempt whose result may have been lost. On abrupt shutdown, accepted inbox/mailbox state survives; live registry entries and sockets are removed on ordinary close.

## Storage and bounds

Default paths are relative to `CLAUDE_CONFIG_DIR` (default `~/.claude`):

```text
bridge-inbox/mailboxes/<host>-<full UUID>.json
bridge-inbox/<host>-<full UUID>.json
```

`CLAUDE_BRIDGE_STATE_DIR` overrides the state root. Use an absolute path on a local Linux/macOS filesystem, not NFS/shared storage. Snapshot files are owned regular files with mode `0600`; directories are private `0700`. FIFO/device/symlink/hardlink destinations and corrupt state are rejected rather than followed or reset. Writes use a private temporary file, fsync, atomic rename and directory fsync.

| Resource | Bound |
|---|---|
| Pending mailbox entries per session | 10,000 |
| Pending inbox entries per session | 10,000 |
| Duplicate receipts per store | 10,000; pending receipts are not evicted |
| Snapshot size per store | 16 MiB including receipts |
| Tool message | 100,000 characters |
| Encoded native frame | 1 MiB |
| Automatic host push | 100,000 UTF-8 bytes including formatting |
| MCP/control request | 1 MiB |
| Peer incoming connection | 2 MiB total / 64 frames |
| Peer/control incoming connections | 64 each |
| Concurrent MCP calls | 64 |
| Active outgoing sends / receipt writes | 200 each |
| Transient delivery notices | 1,000 entries / 64 KiB with overflow notice |

Capacity or write failure refuses new acceptance without evicting unread mail. Completed deduplication history is bounded, so a sufficiently old retransmission can become a new entry. Display metadata, messages and reply addresses remain private to the shared Unix account; processes with that same account's privileges are inside the same trust boundary. This is not cryptographic agent authentication.

Direct legacy/native outgoing sends retain a bounded in-memory receipt history, not a durable outbox. Their uncertain results are never automatically resent. Native model permissions and Claude inbound holds remain authoritative; the bridge changes neither.

## Validation scope

Tests exercise real Unix sockets, private directories, stub native binaries, simultaneous producers/drainers, cancelled reads, process exits, SIGKILL, interrupted persistence, stale PID ownership, atomic-rename races, all six directions and exact-UUID offline recovery. Native CLI smoke tests additionally check lifecycle registration, packaging and available native delivery interfaces. The test suite cannot guarantee future upstream protocol compatibility or model execution/completion.
