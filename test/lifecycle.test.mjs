import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseLifecycle } from '../plugins/claude-bridge/server/lifecycle.mjs';
import { sessionIdentity, sessionControlPath, controlIsLive, ensureSessionRelay } from '../plugins/claude-bridge/server/session.mjs';
import { createMailboxSession, enqueueMailbox, listMailboxSessions } from '../plugins/claude-bridge/server/mailbox.mjs';
import { createInbox } from '../plugins/claude-bridge/server/inbox.mjs';
import { openInboxStore } from '../plugins/claude-bridge/server/inbox-store.mjs';
import { callControl } from '../plugins/claude-bridge/server/cli.mjs';
import { readProcStart } from '../plugins/claude-bridge/server/peer.mjs';
import { fakeClaude, fixtureCleanup, tempDir, waitFor, writeRecord } from './helpers.mjs';

const SERVER = new URL('../plugins/claude-bridge/server/index.mjs', import.meta.url).pathname;
const IDS = {
  claude: '12000000-0000-4000-a000-000000000001',
  codex: '12000000-0000-4000-a000-000000000002',
  agy: '12000000-0000-4000-a000-000000000003',
};
const address = (host) => `bridge:${host}:${IDS[host]}`;

test('lifecycle parser accepts exact native identities across supported hook dialects', () => {
  for (const host of ['codex', 'claude']) {
    assert.deepEqual(parseLifecycle(host, { session_id: IDS[host].toUpperCase(), hook_event_name: 'SessionStart', cwd: '/work' }),
      { host, sessionId: IDS[host], event: 'SessionStart', cwd: '/work' });
    assert.equal(parseLifecycle(host, { session_id: IDS[host], hook_event_name: 'SessionEnd' }).event, 'SessionEnd');
  }
  assert.deepEqual(parseLifecycle('agy', { conversationId: IDS.agy, hookEventName: 'PreInvocation', cwd: '/work' }),
    { host: 'agy', sessionId: IDS.agy, event: 'PreInvocation', cwd: '/work' });
});

test('lifecycle parser rejects ambiguous IDs, malformed paths and unsupported events', () => {
  const valid = { session_id: IDS.codex, hook_event_name: 'SessionStart', cwd: '/work' };
  for (const input of [null, [], {}, { ...valid, session_id: 'short-id' },
    { ...valid, conversationId: IDS.agy }, { ...valid, session_id: false },
    { ...valid, cwd: 'relative' }, { ...valid, cwd: '/work\0elsewhere' },
    { ...valid, hook_event_name: 'Stop' }]) {
    assert.throws(() => parseLifecycle('codex', input));
  }
  assert.throws(() => parseLifecycle('unknown', valid), /host/);
});

test('control endpoints separate hosts and complete session UUIDs', () => {
  const env = { CLAUDE_BRIDGE_SOCKET_DIR: '/tmp/test-bridge-control' };
  assert.notEqual(sessionControlPath('codex', IDS.codex, env), sessionControlPath('agy', IDS.codex, env));
  assert.notEqual(sessionControlPath('codex', IDS.codex, env), sessionControlPath('codex', IDS.agy, env));
  assert.equal(sessionIdentity('codex', IDS.codex.toUpperCase()).sessionId, IDS.codex);
  assert.throws(() => sessionControlPath('codex', '../evil', env), /UUID/);
  assert.throws(() => sessionControlPath('codex', IDS.codex, { CLAUDE_BRIDGE_SOCKET_DIR: 'relative' }), /absolute/);
});

async function fixture(t) {
  const root = tempDir(t, 'cbl-');
  const socks = tempDir(t, 'cbs-');
  const config = path.join(root, 'claude');
  const state = path.join(root, 'state');
  const registry = path.join(config, 'sessions');
  const calls = path.join(root, 'host-calls.jsonl');
  const agentApi = path.join(root, 'agentapi');
  const codexBin = path.join(root, 'codex');
  fs.writeFileSync(codexBin, `#!${process.execPath}
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ host: 'codex', args: process.argv.slice(2) }) + '\\n', { mode: 0o600 });
`, { mode: 0o755 });
  fs.writeFileSync(agentApi, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'get-conversation-metadata') {
  console.log(JSON.stringify({ response: { conversationMetadata: { metadata: { workspaceUris: ['file:///work/test'] } } } }));
} else if (args[0] === 'send-message') {
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ host: 'agy', args }) + '\\n', { mode: 0o600 });
  console.log(JSON.stringify({ success: true }));
} else process.exit(2);
`, { mode: 0o755 });
  const native = await fakeClaude(t, path.join(socks, `${process.pid}.sock`));
  writeRecord(registry, {
    pid: process.pid, procStart: await readProcStart(process.pid), sessionId: IDS.claude,
    kind: 'interactive', name: 'native-claude', status: 'idle', cwd: '/work/test',
    messagingSocketPath: native.socketPath, updatedAt: Date.now(),
  });
  fs.chmodSync(registry, 0o700);
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    CLAUDE_CONFIG_DIR: config, CLAUDE_BRIDGE_STATE_DIR: state,
    CLAUDE_BRIDGE_SOCKET_DIR: socks, CLAUDE_BRIDGE_PROJECT_DIR: '/work/test',
    CODEX_HOME: path.join(root, 'codex-home'), CODEX_CLI_PATH: codexBin,
    AGY_DATA_DIR: path.join(root, 'agy'), AGY_PROJECT_DIR: '/work/test', AGENTAPI_BIN: agentApi,
  };
  const records = () => fs.readdirSync(registry).filter(file => /^\d+\.json$/.test(file))
    .map(file => JSON.parse(fs.readFileSync(path.join(registry, file), 'utf8')));
  const queued = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const children = new Map();
  fixtureCleanup(t).add(async () => {
    for (const child of children.keys()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(children.values());
  });
  const start = async (host, { push = '1', nativeAgy = true } = {}) => {
    const childEnv = { ...env, CLAUDE_BRIDGE_HOST: host, CLAUDE_BRIDGE_SESSION_ID: IDS[host], CLAUDE_BRIDGE_PUSH: push,
      ...(host === 'agy' && { AGY_CONVERSATION_ID: IDS.agy }),
      ...(host === 'claude' && { CLAUDE_BRIDGE_NATIVE_PID: String(process.pid) }) };
    if (host === 'agy' && !nativeAgy) {
      delete childEnv.AGENTAPI_BIN;
      // Native push credentials are absent; the project hint avoids a metadata
      // command, and this PATH cannot discover an unrelated user launcher.
      childEnv.PATH = '/usr/bin:/bin:/usr/sbin';
    }
    const child = spawn(process.execPath, [SERVER, '--daemon'], {
      env: childEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    children.set(child, exited);
    const ctrl = sessionControlPath(host, IDS[host], env);
    await waitFor(async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${host} startup failed: ${stderr}`);
      if (!await controlIsLive(ctrl)) return false;
      return callControl(ctrl, { host, sessionId: IDS[host], tool: 'bridge_ping' }, { timeoutMs: 5000 });
    }, { what: `${host} relay ready`, timeoutMs: 10_000 });
    return {
      child, exited, ctrl,
      call: (tool, args = {}, options = {}) => callControl(ctrl, { host, sessionId: IDS[host], tool, args }, options),
      async stop(signal = 'SIGTERM') { child.kill(signal); return exited; },
    };
  };
  return { root, socks, env, state, registry, native, records, queued, start };
}

test('all six bridge directions retain exact sender identity and FYI stays out of native turns', async (t) => {
  const f = await fixture(t);
  const peers = {};
  for (const host of ['codex', 'agy', 'claude']) peers[host] = await f.start(host);
  for (const source of Object.keys(peers)) {
    for (const destination of Object.keys(peers)) {
      if (source === destination) continue;
      const marker = `${source}-to-${destination}`;
      assert.match(await peers[source].call('send_to_claude', { to: address(destination), message: marker, delivery: 'fyi' }), /Queued/i);
      const read = await peers[destination].call('read_claude_messages', { wait_seconds: 2 });
      assert.ok(read.includes(marker), read);
      assert.ok(read.includes(address(source)), read);
      assert.match(read, /NOT the user/);
      assert.match(read, /FYI/);
    }
  }
  assert.deepEqual(f.queued(), []);
  assert.equal(f.native.frames.filter(frame => frame.type === 'user').length, 0);
});

test('a closed destination accepts durable mail and resumes into the same exact native thread', async (t) => {
  const f = await fixture(t);
  const sender = await f.start('agy');
  const recipient = await f.start('codex');
  const oldPid = recipient.child.pid;
  await recipient.stop();
  const result = await sender.call('send_to_claude', { to: address('codex'), message: 'closed-session-marker' });
  assert.match(result, /Queued/i);
  assert.equal(f.queued().length, 0);
  assert.equal((await listMailboxSessions({ env: f.env })).find(s => s.host === 'codex').unread, 1);
  await sender.stop();
  const resumed = await f.start('codex');
  assert.notEqual(resumed.child.pid, oldPid);
  const call = await waitFor(() => f.queued().find(item => item.host === 'codex'), { what: 'resumed native queue' });
  assert.deepEqual(call.args.slice(0, 4), ['queue', '--thread', IDS.codex, '--message']);
  assert.ok(call.args[4].includes('closed-session-marker'));
  assert.ok(call.args[4].includes(address('agy')));
  assert.match(call.args[4], /Peer agent: Antigravity/);
  const reply = await resumed.call('send_to_claude', { to: address('agy'), message: 'offline-reply', delivery: 'fyi' });
  assert.match(reply, /Queued/i);
  const resumedSender = await f.start('agy');
  assert.match(await resumedSender.call('read_claude_messages', { wait_seconds: 2 }), /offline-reply/);
});

test('idle relays wake the exact Codex, Antigravity and native Claude destination', async (t) => {
  const f = await fixture(t);
  const codex = await f.start('codex');
  const agy = await f.start('agy');
  await f.start('claude');
  await codex.call('send_to_claude', { to: address('agy'), message: 'idle-agy-marker', delivery: 'urgent' });
  const agyCall = await waitFor(() => f.queued().find(item => item.host === 'agy'), { what: 'idle AGY push' });
  assert.equal(agyCall.args[2], IDS.agy);
  assert.ok(agyCall.args[3].includes('idle-agy-marker'));
  await agy.call('send_to_claude', { to: address('codex'), message: 'idle-codex-marker', delivery: 'urgent' });
  const codexCall = await waitFor(() => f.queued().find(item => item.host === 'codex'), { what: 'idle Codex push' });
  assert.equal(codexCall.args[2], IDS.codex);
  assert.ok(codexCall.args[4].includes('idle-codex-marker'));
  await agy.call('send_to_claude', { to: address('claude'), message: 'idle-claude-marker', delivery: 'urgent' });
  const nativeFrame = await waitFor(() => f.native.frames.find(frame => frame.type === 'user' && frame.message.content.includes('idle-claude-marker')),
    { what: 'exact native Claude push' });
  assert.ok(nativeFrame.message.content.includes(address('agy')));
  assert.match(nativeFrame.message.content, /NOT the user/);
});

test('recovered urgent Claude inbox waits for native relay readiness before delivery', async (t) => {
  const f = await fixture(t);
  await createMailboxSession({ host: 'claude', sessionId: IDS.claude, name: 'claude-test', env: f.env });
  const inbox = createInbox({ journalPath: path.join(f.state, `claude-${IDS.claude}.json`) });
  inbox.add({ id: 'urgent-restart', from: address('agy'), senderKind: 'agy', fromName: 'agy-test', text: 'urgent-restart-marker', delivery: 'urgent' });
  inbox.close();
  await f.start('claude');
  await waitFor(() => f.native.frames.some(frame => frame.type === 'user' && frame.message.content.includes('urgent-restart-marker')),
    { what: 'recovered urgent native Claude message' });
});

test('duplicate relay startup shares one owner and never redirects another exact session', async (t) => {
  const f = await fixture(t);
  const owner = await f.start('codex', { push: '0' });
  const before = f.records().filter(record => record.bridgeHost === 'codex');
  const ctrl = await ensureSessionRelay('codex', IDS.codex, { cwd: '/work/test', env: f.env });
  assert.equal(ctrl, owner.ctrl);
  assert.deepEqual(f.records().filter(record => record.bridgeHost === 'codex').map(record => record.pid), before.map(record => record.pid));
  await assert.rejects(callControl(ctrl, { host: 'codex', sessionId: IDS.agy, tool: 'read_claude_messages' }), /different session/);
  await enqueueMailbox(address('codex'), { id: 'owned', from: address('agy'), text: 'right-owner-marker', delivery: 'fyi' }, { env: f.env });
  assert.match(await owner.call('read_claude_messages', { wait_seconds: 2 }), /right-owner-marker/);
});

test('AGY hook IPC consumes eligible messages only in next-turn mode and never consumes FYI', async (t) => {
  for (const mode of ['next-turn', 'manual', 'native']) {
    await t.test(mode, async (t) => {
      const f = await fixture(t);
      const peer = await f.start('agy', { nativeAgy: mode === 'native', push: mode === 'manual' ? '0' : '1' });
      assert.equal(JSON.parse(await peer.call('bridge_ping')).wakeMode, mode);
      for (const [id, delivery] of [['silent', 'fyi'], ['normal', 'normal'], ['urgent', 'urgent']]) {
        await enqueueMailbox(address('agy'), { id, from: address('codex'), senderKind: 'codex', text: `${mode}-${id}-marker`, delivery }, { env: f.env });
      }
      const hook = JSON.parse(await peer.call('bridge_hook_read'));
      if (mode === 'next-turn') {
        assert.match(hook.text, /next-turn-normal-marker/);
        assert.match(hook.text, /next-turn-urgent-marker/);
        assert.doesNotMatch(hook.text, /silent-marker/);
        assert.match(hook.text, /NOT the user/);
        assert.deepEqual(f.queued(), []);
        assert.equal(JSON.parse(await peer.call('bridge_hook_read')).text, '');
      } else {
        assert.equal(hook.text, '', `${mode} hook must not consume automatic context`);
      }
      const read = await peer.call('read_claude_messages', { wait_seconds: 2 });
      assert.ok(read.includes(`${mode}-silent-marker`), read);
      if (mode === 'manual') {
        assert.match(read, /manual-normal-marker/);
        assert.match(read, /manual-urgent-marker/);
        assert.deepEqual(f.queued(), []);
      }
      if (mode === 'next-turn') {
        assert.doesNotMatch(read, /next-turn-normal-marker|next-turn-urgent-marker/);
      }
    });
  }
});

test('a cancelled AGY hook read cannot consume mail after waiting for a contended mailbox', async (t) => {
  const f = await fixture(t);
  const peer = await f.start('agy', { nativeAgy: false });
  await enqueueMailbox(address('agy'), { id: 'cancelled-hook', from: address('codex'), text: 'still-unread-after-cancel' }, { env: f.env });
  const inboxFile = path.join(f.state, `agy-${IDS.agy}.json`);
  await waitFor(() => JSON.parse(fs.readFileSync(inboxFile, 'utf8')).messages.some(message => message.id === 'cancelled-hook'));
  const held = openInboxStore(path.join(f.state, 'mailboxes', `agy-${IDS.agy}.json`), { maxBytes: 16 * 1024 * 1024 });
  fixtureCleanup(t).add(() => held.close());
  const controller = new AbortController();
  const reading = peer.call('bridge_hook_read', {}, { signal: controller.signal });
  const cancelled = assert.rejects(reading, /cancelled/);
  try {
    await new Promise(resolve => setTimeout(resolve, 75));
    controller.abort();
    await cancelled;
    // Let the relay observe FIN while its drain is still waiting for our lock.
    await new Promise(resolve => setTimeout(resolve, 50));
  } finally { held.close(); }
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.match(await peer.call('read_claude_messages'), /still-unread-after-cancel/);
  assert.deepEqual(f.queued(), []);
});
