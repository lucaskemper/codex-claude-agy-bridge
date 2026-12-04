#!/usr/bin/env node
/** Command hooks register exact native identities without asking a model to call a tool. */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureSessionRelay, controlIsLive, sessionControlPath, sessionIdentity } from './session.mjs';
import { callControl } from './cli.mjs';
import * as claude from './claude.mjs';
import * as agy from './agy.mjs';
import * as codex from './codex.mjs';

export function parseLifecycle(host, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a native hook object.');
  const supplied = [input.session_id, input.conversation_id, input.conversationId].filter(value => value !== undefined);
  if (!supplied.length) throw new Error('Hook omitted the exact session UUID.');
  const ids = supplied.map(value => sessionIdentity(host, value).sessionId);
  if (new Set(ids).size !== 1) throw new Error('Conflicting hook session identities.');
  if (input.cwd !== undefined && (typeof input.cwd !== 'string' || !path.isAbsolute(input.cwd) || input.cwd.includes('\0'))) throw new Error('Hook cwd must be absolute.');
  const event = input.hook_event_name || input.hookEventName;
  if (!['SessionStart', 'SessionEnd', 'PreInvocation'].includes(event)) throw new Error('Unsupported lifecycle hook event.');
  return { host, sessionId: ids[0], cwd: input.cwd, event };
}

async function main() {
  const host = process.argv[2];
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw) > 1024 * 1024) throw new Error('Hook input exceeds 1 MiB.');
  }
  const hook = parseLifecycle(host, JSON.parse(raw));
  const file = sessionControlPath(host, hook.sessionId);
  const env = { ...process.env };
  if (host === 'claude') {
    const native = await claude.inspectHost();
    if (native.sessionId && native.sessionId !== hook.sessionId) throw new Error('Hook UUID conflicts with native Claude parent.');
    if (native.nativePid) {
      env.CLAUDE_BRIDGE_NATIVE_PID = String(native.nativePid);
      env.CLAUDE_BRIDGE_OWNER_PID = String(native.nativePid);
      env.CLAUDE_BRIDGE_OWNER_START = native.nativeStart;
    }
  } else if (host === 'agy') {
    const native = await agy.inspectHost();
    if (native.conversationId && native.conversationId !== hook.sessionId) throw new Error('Hook UUID conflicts with native Antigravity parent.');
    if ((native.nativePid || native.hostPid) && (native.nativeStart || native.hostProcStart)) {
      env.CLAUDE_BRIDGE_OWNER_PID = String(native.nativePid || native.hostPid);
      env.CLAUDE_BRIDGE_OWNER_START = native.nativeStart || native.hostProcStart;
    }
  } else if (host === 'codex') {
    const native = await codex.inspectHost();
    if (native.codexBin) env.CODEX_CLI_PATH = native.codexBin;
    if (native.nativePid && native.nativeStart) {
      env.CLAUDE_BRIDGE_OWNER_PID = String(native.nativePid);
      env.CLAUDE_BRIDGE_OWNER_START = native.nativeStart;
    }
  }
  if (hook.event === 'SessionEnd') {
    if (await controlIsLive(file)) await callControl(file, { tool: 'bridge_stop', host, sessionId: hook.sessionId,
      ownerPid: env.CLAUDE_BRIDGE_OWNER_PID, ownerStart: env.CLAUDE_BRIDGE_OWNER_START }, { timeoutMs: 5000 });
    return;
  }
  await ensureSessionRelay(host, hook.sessionId, { cwd: hook.cwd, env });
  if (host === 'agy') {
    // AGY's native hook runner receives the exact conversation but some CLI
    // versions omit authenticated agentapi context. The relay then keeps peer
    // messages durable until this native next-turn delivery point.
    let text = '';
    if (hook.event === 'PreInvocation') {
      const response = await callControl(file, { tool: 'bridge_hook_read', host, sessionId: hook.sessionId }, { timeoutMs: 5000 });
      let parsed;
      try { parsed = JSON.parse(response); } catch { throw new Error('Invalid bridge hook response.'); }
      if (!parsed || typeof parsed.text !== 'string') throw new Error('Invalid bridge hook response.');
      text = parsed.text;
    }
    // Native camelCase/protojson contract. Preserve the peer provenance inside
    // the injected text; FYI and uncertain pushes stay unread in the relay.
    console.log(JSON.stringify(text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {}));
  }
  // Codex/Claude registration itself adds no model context or model call.
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(err => { console.error(`[claude-bridge] ${err.message}`); process.exitCode = 1; });
}
