# Native compatibility checks for 0.5.0

Checked on Linux on 4 December 2026. These are compatibility observations for the named installed versions, separate from the automated real-socket/stub test suite. They are not guarantees about future native releases or model task completion.

All native messaging probes used disposable conversations and temporary state. Existing research conversations were not messaged, restarted or interrupted. Credentials and conversation contents are not included in this report.

## Codex 0.174.0

- Native plugin marketplace installation succeeded. The host loaded exactly the Codex SessionStart/SessionEnd hook definitions, including their absolute installed paths.
- Untrusted hooks were reported as untrusted and skipped. Plugin installation does not grant hook trust; the user reviews them through `/hooks`. No trust hashes or bypass flags were used.
- Two disposable threads invoked an MCP test tool with distinct, exact `threadId` metadata. Initialization alone supplied no thread UUID. The bridge therefore uses trusted lifecycle input or exact per-call metadata rather than inherited shared-process state.
- A persistent disposable thread's rollout was materialized against a localhost-only failing provider. After its app-server stopped, native `codex queue --thread UUID --message TEXT` succeeded. A fresh app-server listed no loaded threads but returned the same queued entry from that exact thread's native queue.
- A thread that never materialized a rollout failed native queue explicitly. It was not reported delivered.
- The automated bridge test suite additionally exercises multiple UUIDs on one MCP connection, each with a separate immutable relay.

## Claude Code 2.1.336

- Native validation and installation accepted the Claude plugin and marketplace. Current Claude reserves third-party names beginning with `claude-`, so the Claude adapter is `agent-bridge`; Codex and AGY keep their existing plugin name.
- Native inventory showed exactly two Claude lifecycle hooks and one MCP server. The Claude manifest's same-name MCP entry correctly replaced the Codex default with an absolute path and `CLAUDE_BRIDGE_HOST=claude`.
- A stream-JSON test session registered its exact UUID before any model tool call. Control metadata identified the actual native owner PID/start generation.
- A normal peer message woke the idle native session. The model endpoint was a localhost-only failing provider, preventing an external model request during the test.
- Closing the native process removed its relay endpoint. Normal, urgent and FYI messages were queued with the receiver absent; `claude --resume` restored the exact original UUID and recovered them. Normal/urgent attempted native input; FYI stayed silent for explicit reading.
- Native SDK/stream-JSON mode did **not** emit a correlated delivery receipt. The bridge correctly reported **unconfirmed**, retained the affected messages, and warned against automatic resend. Acceptance/wakeup observed in the native stream is not a substitute for a protocol receipt.

## Antigravity CLI 1.5.24

- Native validation accepts the root plugin manifest, AGY `mcp_config.json`, and CLI hook dialect. The warning that AGY ignores Codex's `.mcp.json` is expected.
- SessionStart and PreInvocation provide camelCase `conversationId`, `cwd`, and `hookEventName`. The native environment also supplies `ANTIGRAVITY_CONVERSATION_ID`. SessionEnd is not a supported AGY CLI hook.
- Exact presence descriptors identify the nearest native owner; parent/ancestor identity is bounded and does not scan other conversations.
- The installed `agentapi` wrapper could point at a deleted versioned AGY launcher after an update. The adapter now selects the verified current launcher and its native `agentapi` subcommand, while explicit executable overrides remain authoritative.
- In this CLI release, ordinary MCP, plugin hooks, direct project hooks and direct global hooks did **not** receive `ANTIGRAVITY_LS_ADDRESS` or `ANTIGRAVITY_CSRF_TOKEN`. Native API calls without the required authentication were rejected. Those failures were not bypassed or reclassified as successful delivery.
- Google's documented [sidecars](https://antigravity.google/docs/sidecars) are marked **Antigravity App**. Native CLI probes, including explicitly enabled disposable sidecars, did not provide that App capability. No sidecar or authentication-setting workaround is installed by this bridge.
- The bridge advertises **next turn** when the native API context is absent. SessionStart registers the mailbox; PreInvocation injects a bounded normal/urgent batch through the native hook output. FYI, uncertain and in-flight entries remain in the explicit inbox. With a legitimate native API environment or an explicit credential-providing wrapper, the native push path remains available.
- A real native resume test queued three messages while its disposable conversation and relay were closed. Resuming the exact UUID injected the normal and urgent markers with their original peer provenance; the model returned both markers without a tool call. FYI remained durably unread. Native command hooks ran from the plugin root, confirming the relative lifecycle command. Registration alone used no model tokens; the final injection check used a small disposable model turn.

## Automated verification

The dependency-free test suite covers all six host directions, real UDS transport, offline/restarted receivers, sender identity, native receipt uncertainty, full-inbox backpressure, shared-MCP routing, owner generation changes, cancellation and crash recovery.

One actual intermittent producer race was reproduced: an owner lock unlinked between open and fstat had link count zero. The fix treats this as a released lock while preserving ownership/type/permission checks. Forty concurrent stress runs passed afterward, alongside deterministic regression cases for that race and atomically replaced mailbox snapshots.

Test cleanup waits for owned subprocesses and watchers before deleting their temporary state. Tests exit naturally; forced test-runner termination is not used to conceal resource leaks.

The CI matrix is Node 20/22/24 on Ubuntu and macOS. Check the pull request's actual job results; a configured job is not evidence that its runner executed.
