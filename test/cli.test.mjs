import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { callControl, parseCommand } from '../plugins/claude-bridge/server/cli.mjs';
import { createMailboxSession } from '../plugins/claude-bridge/server/mailbox.mjs';
import { controlIsLive, sessionControlPath } from '../plugins/claude-bridge/server/session.mjs';
import { readProcStart } from '../plugins/claude-bridge/server/peer.mjs';
import { fixtureCleanup, tempDir, waitFor } from './helpers.mjs';

const CLI = new URL('../plugins/claude-bridge/server/cli.mjs', import.meta.url).pathname;

test('CLI validates commands and waits before starting a daemon', () => {
  for (const args of [[], ['list'], ['list', '--peers'], ['list', '-p'], ['list_claude_sessions']]) {
    assert.deepEqual(parseCommand(args), { tool: 'list_claude_sessions', args: { include_peers: true } });
  }
  assert.deepEqual(parseCommand(['read', '--wait', '0.25']), { tool: 'read_claude_messages', args: { wait_seconds: 0.25 } });
  assert.deepEqual(parseCommand(['send', 'engine', 'hello', 'world']), { tool: 'send_to_claude', args: { to: 'engine', message: 'hello world' } });
  for (const args of [['wat'], ['send'], ['send', 'engine', ' '], ['rename', ''], ['rename', 'engine', 'extra'], ['list', '--wat'], ['read', '--wait'], ['read', '--wait', 'Infinity'], ['read', '-1'], ['read', '841'], ['read', '1', 'extra']]) {
    assert.throws(() => parseCommand(args), undefined, JSON.stringify(args));
  }
});

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('CLI never launches a default daemon or guesses a conversation', async (t) => {
  const dir = tempDir(t, 'cli-');
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, AGY_DATA_DIR: dir, CLAUDE_BRIDGE_SOCKET_DIR: dir };
  const missing = await runCli(['list'], env);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /exact Antigravity conversation UUID/);
  const invalidCommand = await runCli(['send'], env);
  assert.equal(invalidCommand.code, 1);
  assert.match(invalidCommand.stderr, /Usage: cli.mjs send/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('CLI starts and reuses one owned relay, lists other hosts by default and refuses a different live owner', async (t) => {
  const root = tempDir(t, 'cli-');
  const sessionId = '0190a1b2-0000-7000-8000-0000000000c1';
  const codexId = '0190a1b2-0000-7000-8000-0000000000c2';
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    AGY_DATA_DIR: path.join(root, 'agy'), AGY_PROJECT_DIR: root, AGY_CONVERSATION_ID: sessionId,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CLAUDE_BRIDGE_STATE_DIR: path.join(root, 'state'),
    CLAUDE_BRIDGE_SOCKET_DIR: path.join(root, 'socks'), CLAUDE_BRIDGE_PUSH: '0',
    CLAUDE_BRIDGE_OWNER_PID: String(process.pid), CLAUDE_BRIDGE_OWNER_START: await readProcStart(process.pid),
  };
  const socket = sessionControlPath('agy', sessionId, env);
  const request = (tool, args = {}) => callControl(socket, { host: 'agy', sessionId, tool, ...args }, { timeoutMs: 5000 });
  const ping = async () => JSON.parse(await request('bridge_ping'));
  fixtureCleanup(t).add(async () => {
    if (!await controlIsLive(socket)) return;
    const status = await ping();
    await request('bridge_stop', { ownerPid: status.ownerPid, ownerStart: status.ownerStart });
    await waitFor(() => !fs.existsSync(socket), { what: 'CLI relay shutdown' });
  });
  await createMailboxSession({ host: 'codex', sessionId: codexId, name: 'offline-codex', cwd: root, env });

  const first = await runCli(['list'], env);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /offline-codex/);
  assert.ok(first.stdout.includes(`bridge:codex:${codexId}`));
  const inode = fs.statSync(socket).ino;
  const original = await ping();
  assert.equal(original.ownerPid, String(process.pid));
  assert.equal(original.ownerStart, env.CLAUDE_BRIDGE_OWNER_START);
  assert.equal(original.daemon, true);

  const again = await runCli(['list', '--peers'], env);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(fs.statSync(socket).ino, inode);

  const refused = await runCli(['list'], { ...env, CLAUDE_BRIDGE_OWNER_PID: '2147483647', CLAUDE_BRIDGE_OWNER_START: 'another-generation' });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /another live native process/);
  assert.equal(fs.statSync(socket).ino, inode);
  assert.equal((await ping()).ownerPid, original.ownerPid);
});

async function controlStub(t, onRequest) {
  const socket = path.join(tempDir(t, 'cli-'), 'test.sock');
  const server = net.createServer((conn) => {
    conn.on('error', () => {});
    conn.once('data', () => onRequest(conn));
  });
  await new Promise((resolve) => server.listen(socket, resolve));
  t.after(() => server.close());
  return socket;
}

const payload = { tool: 'list_claude_sessions', args: {} };

test('CLI control client accepts a complete response without waiting for peer EOF', async (t) => {
  const socket = await controlStub(t, (conn) => conn.write(JSON.stringify({ ok: true, text: 'sessions' }) + '\n'));
  assert.equal(await callControl(socket, payload, { timeoutMs: 1000 }), 'sessions');
});

test('CLI control client bounds silent, oversized, malformed and truncated responses', async (t) => {
  const silent = await controlStub(t, () => {});
  await assert.rejects(callControl(silent, payload, { timeoutMs: 100 }), /Timed out/);
  const oversized = await controlStub(t, (conn) => conn.write('x'.repeat(100)));
  await assert.rejects(callControl(oversized, payload, { maxResponseBytes: 50 }), /size limit/);
  const malformed = await controlStub(t, (conn) => conn.end('this is not json\n'));
  await assert.rejects(callControl(malformed, payload), /Invalid response/);
  const truncated = await controlStub(t, (conn) => conn.end('{"ok":true'));
  await assert.rejects(callControl(truncated, payload), /without a complete response/);
  const negative = await controlStub(t, (conn) => conn.end(JSON.stringify({ ok: false, error: 'wrong conversation' }) + '\n'));
  await assert.rejects(callControl(negative, payload), /wrong conversation/);
});

test('CLI parses explicit delivery without changing legacy send syntax', () => {
  assert.deepEqual(parseCommand(['send','--delivery','fyi','engine','note']), {
    tool:'send_to_claude', args:{to:'engine',message:'note',delivery:'fyi'}
  });
  assert.throws(()=>parseCommand(['send','--delivery','unknown','engine','note']),/delivery must be/);
  assert.throws(()=>parseCommand(['send','--delivery','urgent']),/Usage/);
});
