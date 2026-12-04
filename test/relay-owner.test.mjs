import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createControlServer } from '../plugins/claude-bridge/server/control.mjs';
import { callControl } from '../plugins/claude-bridge/server/cli.mjs';
import { controlIsLive, ensureSessionRelay, sessionControlPath } from '../plugins/claude-bridge/server/session.mjs';
import { enqueueMailbox } from '../plugins/claude-bridge/server/mailbox.mjs';
import { acquireLocalOwnership } from '../plugins/claude-bridge/server/inbox-store.mjs';
import { readProcStart } from '../plugins/claude-bridge/server/peer.mjs';
import { fixtureCleanup, tempDir, waitFor } from './helpers.mjs';

const SERVER = fileURLToPath(new URL('../plugins/claude-bridge/server/index.mjs', import.meta.url));
const LIFECYCLE = fileURLToPath(new URL('../plugins/claude-bridge/server/lifecycle.mjs', import.meta.url));
const SESSION = '0190a1b2-0000-7000-8000-0000000000a1';

async function ownerProcess(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exited = new Promise(resolve => child.once('exit', resolve));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
  };
  fixtureCleanup(t).add(stop);
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  return { pid: String(child.pid), start: await readProcStart(child.pid), stop };
}

function fixture(t, host = 'codex') {
  const root = tempDir(t, 'cro-');
  const env = { PATH: process.env.PATH, HOME: process.env.HOME,
    CLAUDE_BRIDGE_HOST: host, CLAUDE_BRIDGE_PUSH: '0',
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CLAUDE_BRIDGE_STATE_DIR: path.join(root, 'state'),
    CLAUDE_BRIDGE_SOCKET_DIR: path.join(root, 'socks'), CODEX_HOME: path.join(root, 'codex'),
  };
  for (const name of ['claude', 'state', 'socks', 'codex']) fs.mkdirSync(path.join(root, name), { mode: 0o700 });
  const file = sessionControlPath(host, SESSION, env);
  const request = (tool, args = {}) => callControl(file, { host, sessionId: SESSION, tool, ...args }, { timeoutMs: 5000 });
  const ping = async () => JSON.parse(await request('bridge_ping'));
  const stop = async () => {
    if (!await controlIsLive(file)) return;
    const status = await ping();
    await request('bridge_stop', { ownerPid: status.ownerPid, ownerStart: status.ownerStart });
    await waitFor(() => !fs.existsSync(file), { what: 'test relay shutdown' });
  };
  fixtureCleanup(t).add(stop);
  const ownedEnv = owner => ({ ...env, CLAUDE_BRIDGE_OWNER_PID: owner.pid, CLAUDE_BRIDGE_OWNER_START: owner.start });
  const start = owner => ensureSessionRelay(host, SESSION, { cwd: root, env: ownedEnv(owner) });
  const records = () => {
    const dir = path.join(env.CLAUDE_CONFIG_DIR, 'sessions');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => /^\d+\.json$/.test(name)).flatMap(name => {
      try { return [JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))]; } catch { return []; }
    }) : [];
  };
  const enqueue = text => enqueueMailbox(`bridge:${host}:${SESSION}`, {
    from: 'bridge:codex:0190a1b2-0000-7000-8000-0000000000b1', fromName: 'test-sender', senderKind: 'codex',
    id: text, text, delivery: 'fyi',
  }, { env });
  return { root, env, file, host, ownedEnv, start, stop, ping, request, records, enqueue };
}

async function startProxy(t, f, owner) {
  const child = spawn(process.execPath, [SERVER], { env: f.ownedEnv(owner), stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  fixtureCleanup(t).add(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
  });
  child.stdin.on('error', () => {});
  let buffer = '', stderr = '', nextId = 0;
  const responses = new Map();
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const value = JSON.parse(buffer.slice(0, index));
      responses.set(value.id, value);
      buffer = buffer.slice(index + 1);
    }
  });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const call = async (name, args = {}) => {
    const id = ++nextId;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { name, arguments: args, _meta: { threadId: SESSION } },
    }) + '\n');
    const response = await waitFor(() => {
      if (responses.has(id)) return responses.get(id);
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Proxy exited: ${stderr}`);
      return false;
    }, { what: 'proxy tool response', timeoutMs: 10_000 });
    assert.equal(response.result?.isError, undefined, response.result?.content?.[0]?.text || JSON.stringify(response));
    return response.result.content[0].text;
  };
  return { child, call };
}

test('the same native process generation reuses its relay without replacing the endpoint', async (t) => {
  const f = fixture(t);
  const owner = await ownerProcess(t);
  assert.equal(await f.start(owner), f.file);
  const before = f.records();
  const inode = fs.statSync(f.file).ino;
  assert.equal(await f.start(owner), f.file);
  assert.equal(fs.statSync(f.file).ino, inode);
  assert.deepEqual(f.records().map(record => record.pid), before.map(record => record.pid));
  assert.equal((await f.ping()).ownerPid, owner.pid);
  assert.equal((await f.ping()).ownerStart, owner.start);
});

test('a different live native owner cannot take over an existing session relay', async (t) => {
  const f = fixture(t);
  const original = await ownerProcess(t);
  const competing = await ownerProcess(t);
  await f.start(original);
  const inode = fs.statSync(f.file).ino;
  await assert.rejects(f.start(competing), /another live native process/);
  assert.equal(fs.statSync(f.file).ino, inode);
  const status = await f.ping();
  assert.equal(status.ownerPid, original.pid);
  assert.equal(status.ownerStart, original.start);
});

test('a proven-dead native owner is replaced and the unread inbox survives', async (t) => {
  const f = fixture(t);
  const original = await ownerProcess(t);
  const replacement = await ownerProcess(t);
  await f.start(original);
  const oldRelay = f.records().find(record => record.bridgeSessionId === SESSION).pid;
  await f.enqueue('survives-owner-replacement');
  const inbox = path.join(f.env.CLAUDE_BRIDGE_STATE_DIR, `codex-${SESSION}.json`);
  await waitFor(() => fs.readFileSync(inbox, 'utf8').includes('survives-owner-replacement'));
  await original.stop();
  await f.start(replacement);
  const status = await f.ping();
  assert.equal(status.ownerPid, replacement.pid);
  assert.equal(status.ownerStart, replacement.start);
  assert.notEqual(f.records().find(record => record.bridgeSessionId === SESSION).pid, oldRelay);
  assert.match(await f.request('read_claude_messages', { args: {} }), /survives-owner-replacement/);
});

test('a reused PID can retire only the recorded old generation before replacement', async (t) => {
  const f = fixture(t);
  const reused = await ownerProcess(t);
  const replacement = await ownerProcess(t);
  const oldStart = `prior-generation-${reused.start}`;
  const stops = [];
  let old;
  old = await createControlServer({ socketPath: f.file, handler: async request => {
    if (request.tool === 'bridge_ping') return JSON.stringify({ host: f.host, sessionId: SESSION,
      ownerPid: reused.pid, ownerStart: oldStart });
    assert.equal(request.tool, 'bridge_stop');
    assert.equal(request.ownerPid, reused.pid);
    assert.equal(request.ownerStart, oldStart);
    stops.push(request);
    setTimeout(() => old.close(), 10);
    return 'old generation stopped';
  } });
  fixtureCleanup(t).add(() => old.close());
  await f.start(replacement);
  assert.equal(stops.length, 1);
  assert.equal((await f.ping()).ownerPid, replacement.pid);
  // Reclaiming a relay never terminates the unrelated process reusing the PID.
  assert.equal(await readProcStart(Number(reused.pid)), reused.start);
});

test('a delayed SessionEnd from an old owner cannot stop its replacement', async (t) => {
  const f = fixture(t, 'claude');
  const original = await ownerProcess(t);
  const replacement = await ownerProcess(t);
  await f.start(replacement);
  const child = spawn(process.execPath, [LIFECYCLE, 'claude'], {
    env: f.ownedEnv(original), stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  fixtureCleanup(t).add(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
  });
  child.stdin.end(JSON.stringify({ session_id: SESSION, hook_event_name: 'SessionEnd', cwd: f.root }));
  assert.equal(await exited, 1);
  assert.match(stderr, /another native process generation; stop refused/);
  assert.equal(await controlIsLive(f.file), true);
  assert.equal((await f.ping()).ownerPid, replacement.pid);
});

test('a proxy reconnects before its next operation and drains messages queued while the relay was stopped', async (t) => {
  const f = fixture(t);
  const owner = await ownerProcess(t);
  await f.start(owner);
  const proxy = await startProxy(t, f, owner);
  assert.ok((await proxy.call('list_claude_sessions')).includes(`bridge:codex:${SESSION}`));
  assert.equal(f.records().some(record => record.pid === proxy.child.pid), false);
  await f.stop();
  await f.enqueue('queued-during-proxy-reconnect');
  assert.match(await proxy.call('read_claude_messages'), /queued-during-proxy-reconnect/);
  assert.equal(f.records().find(record => record.bridgeSessionId === SESSION).pid, proxy.child.pid);
  assert.match(await proxy.call('read_claude_messages'), /No new messages/);
});

test('startup retries an exited contender when the control ownership election has no winner', async (t) => {
  const f = fixture(t);
  const owner = await ownerProcess(t);
  const release = acquireLocalOwnership(f.file, { label: 'Control socket' });
  fixtureCleanup(t).add(release);
  const starting = f.start(owner);
  starting.catch(() => {});
  try {
    const log = f.file.replace(/\.ctrl$/, '.log');
    await waitFor(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('Relay startup failed: A bridge already owns this control socket'),
      { what: 'failed contender to release its startup ownership claim' });
  } finally {
    release();
  }
  assert.equal(await starting, f.file);
  assert.equal((await f.ping()).ownerPid, owner.pid);
  assert.equal((await f.ping()).ownerStart, owner.start);
  assert.equal(f.records().filter(record => record.bridgeSessionId === SESSION).length, 1);
});

test('startup does not retry a daemon failure unrelated to ownership contention', async (t) => {
  const f = fixture(t);
  const owner = await ownerProcess(t);
  fs.writeFileSync(path.join(f.env.CLAUDE_BRIDGE_STATE_DIR, `codex-${SESSION}.json`), '{invalid', { mode: 0o600 });
  // The parent may observe the failed ping before it observes the child's exit.
  // Either boundary must reject without starting another daemon.
  await assert.rejects(f.start(owner));
  const logFile = f.file.replace(/\.ctrl$/, '.log');
  const log = await waitFor(() => {
    const text = fs.readFileSync(logFile, 'utf8');
    return text.includes('Relay startup failed: Corrupt inbox snapshot:') && text;
  }, { what: 'original corrupt snapshot failure' });
  assert.equal(log.match(/Relay startup failed:/g)?.length, 1, log);
  await waitFor(() => !fs.existsSync(f.file), { what: 'failed relay endpoint cleanup' });
  assert.equal(await controlIsLive(f.file), false);
});

test('concurrent starts with different live native owners cannot both claim the same session', async (t) => {
  const f = fixture(t);
  const first = await ownerProcess(t);
  const second = await ownerProcess(t);
  const results = await Promise.allSettled([f.start(first), f.start(second)]);
  const accepted = results.filter(result => result.status === 'fulfilled');
  const refused = results.filter(result => result.status === 'rejected');
  const diagnostic = () => {
    const log = f.file.replace(/\.ctrl$/, '.log');
    return `only the winning native generation may acquire this relay; outcomes: ${results.map(result =>
      result.status === 'fulfilled' ? 'accepted' : String(result.reason?.stack || result.reason)).join('\n')}\n` +
      (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '(no relay log)');
  };
  assert.equal(accepted.length, 1, diagnostic());
  assert.equal(refused.length, 1);
  assert.match(refused[0].reason.message, /another live native process|another native process won/i);
  const status = await f.ping();
  const winner = results[0].status === 'fulfilled' ? first : second;
  assert.equal(status.ownerPid, winner.pid);
  assert.equal(status.ownerStart, winner.start);
});
