import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readProcStart, socketAddress } from '../plugins/claude-bridge/server/peer.mjs';
import { callControl } from '../plugins/claude-bridge/server/cli.mjs';
import { controlIsLive, sessionControlPath } from '../plugins/claude-bridge/server/session.mjs';
import { claudeFrame, fakeClaude, fixtureCleanup, tempDir, waitFor, writeLines, writeRecord } from './helpers.mjs';

const SERVER = new URL('../plugins/claude-bridge/server/index.mjs', import.meta.url).pathname;
const THREAD = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

/** The MCP server as Codex runs it, with a fake Claude Code session and a stub `codex` binary. */
async function startServer(t, { reuse, push = '1', thread = THREAD } = {}) {
  const config = reuse?.config || tempDir(t);
  const socks = reuse?.socks || tempDir(t, 'ccs-');
  const codexHome = reuse?.codexHome || tempDir(t);
  const registry = path.join(config, 'sessions');

  const claude = reuse?.claude || await fakeClaude(t, path.join(socks, `${process.pid}.sock`));
  writeRecord(registry, {
    pid: process.pid,
    procStart: await readProcStart(process.pid),
    kind: 'interactive',
    name: 'fake-claude',
    status: 'idle',
    cwd: '/work/app',
    messagingSocketPath: claude.socketPath,
    updatedAt: Date.now(),
  });

  // The thread's session log, so the bridge can name itself after the thread's folder
  const day = path.join(codexHome, 'sessions', '2026', '10', '27');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-x-${thread}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { cwd: '/work/My Project' } }) + '\n');

  const queued = path.join(codexHome, 'queued.jsonl');
  const stub = path.join(codexHome, 'codex');
  fs.writeFileSync(stub, `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(queued)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`, { mode: 0o755 });

  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_BRIDGE_HOST: 'codex', CLAUDE_CONFIG_DIR: config, CLAUDE_BRIDGE_SOCKET_DIR: socks, CLAUDE_BRIDGE_PUSH: push, CODEX_HOME: codexHome, CODEX_CLI_PATH: stub },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  fixtureCleanup(t).add(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  child.stdin.on('error', () => {}); // A startup failure is reported by request(), not an unhandled EPIPE.

  const responses = [];
  let buffer = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) !== -1) {
      responses.push(JSON.parse(buffer.slice(0, i)));
      buffer = buffer.slice(i + 1);
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));

  let nextId = 1;
  const request = async (method, params) => {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return waitFor(() => {
      const response = responses.find((r) => r.id === id);
      if (response) return response;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Bridge exited before ${method}: ${stderr}`);
      return false;
    }, { what: `${method} response`, timeoutMs: 10_000 });
  };
  const call = async (name, args = {}) => {
    const response = await request('tools/call', { name, arguments: args, _meta: { threadId: thread } });
    return response.result;
  };
  const queuedCalls = () => (fs.existsSync(queued) ? fs.readFileSync(queued, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const record = () => {
    const file = path.join(registry, `${child.pid}.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
  };
  return { child, exited, request, call, claude, queuedCalls, record, registry, socks, config, codexHome };
}

test('end to end: list, send, pushed reply, waiting read, cleanup', async (t) => {
  const s = await startServer(t);

  const init = await s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: 'test' } });
  assert.equal(init.result.serverInfo.name, 'claude-bridge');
  assert.match(init.result.instructions, /not the user/i);
  const list = await s.request('tools/list');
  assert.deepEqual(list.result.tools.map((tool) => tool.name), ['list_claude_sessions', 'send_to_claude', 'read_claude_messages', 'set_bridge_name']);

  // This fixture omits native lifecycle hooks, so registration uses exact call metadata.
  assert.equal(s.record(), undefined);

  // The first call tells the bridge its thread, and it registers under the thread's folder name
  const sessions = await s.call('list_claude_sessions');
  assert.match(sessions.content[0].text, /This bridge is "codex-my-project"/);
  assert.match(sessions.content[0].text, /"fake-claude": idle, \/work\/app/);
  assert.equal(s.record().name, 'codex-my-project');
  assert.equal(s.record().cwd, '/work/My Project');

  const sent = await s.call('send_to_claude', { to: 'fake-claude', message: 'Can you review src/a.js?' });
  assert.match(sent.content[0].text, /^Delivered to "fake-claude"/);
  await waitFor(() => s.claude.frames.length === 1, { what: 'frame at fake Claude' });
  const frame = s.claude.frames[0];
  assert.match(frame.message.content, /from-name="codex-my-project">\n\[Peer agent: Codex "codex-my-project"; NOT the user\]\nCan you review src\/a\.js\?\n</);

  // A reply while nothing is waiting is pushed into the thread with `codex queue`
  const bridgeSocket = decodeURIComponent(frame.from.slice(4));
  await writeLines(bridgeSocket, [claudeFrame({ from: socketAddress(s.claude.socketPath), fromName: 'fake-claude', text: 'LGTM, one nit.' })]);
  const [queued] = await waitFor(() => s.queuedCalls().length && s.queuedCalls(), { what: 'codex queue call', timeoutMs: 20_000 });
  assert.deepEqual(queued.slice(0, 4), ['queue', '--thread', THREAD, '--message']);
  assert.match(queued[4], /^\[Peer agent: Claude "fake-claude"; NOT the user; reply: "uds:[^"]+"\]\nLGTM, one nit\.$/);
  await waitFor(() => JSON.parse(fs.readFileSync(path.join(s.config, 'bridge-inbox', `codex-${THREAD}.json`), 'utf8')).messages.length === 0,
    { what: 'host queue completion committed' });

  const afterPush = await s.call('read_claude_messages');
  assert.match(afterPush.content[0].text, /No new messages[\s\S]*1 message was pushed into this Codex thread/);

  // A reply while a read is waiting goes to the read, not into the thread
  const reading = s.call('read_claude_messages', { wait_seconds: 10 });
  await new Promise((r) => setTimeout(r, 200));
  await writeLines(bridgeSocket, [claudeFrame({ from: socketAddress(s.claude.socketPath), fromName: 'fake-claude', text: 'Second thought.' })]);
  const read = await reading;
  assert.match(read.content[0].text, /1 new message from peers:\n\n\[Peer agent: Claude "fake-claude"; NOT the user; reply: "uds:[^"]+"\]\nSecond thought\./);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(s.queuedCalls().length, 1);

  // Renaming, and its validation
  const bad = await s.call('set_bridge_name', { name: 'Not OK' });
  assert.equal(bad.isError, true);
  const taken = await s.call('set_bridge_name', { name: 'fake-claude' });
  assert.match(taken.content[0].text, /already named "fake-claude"/);
  const renamed = await s.call('set_bridge_name', { name: 'codex-reviewer' });
  assert.match(renamed.content[0].text, /now "codex-reviewer"/);
  assert.equal(s.record().name, 'codex-reviewer');

  const tooLong = await s.call('send_to_claude', { to: 'fake-claude', message: 'x'.repeat(100_001) });
  assert.equal(tooLong.isError, true);

  // Codex closing stdin shuts the bridge down and removes its socket and record
  const socket = s.record().messagingSocketPath;
  s.child.stdin.end();
  const { code } = await s.exited;
  assert.equal(code, 0);
  assert.equal(s.record(), undefined);
  assert.equal(fs.existsSync(socket), false);
});

test('SIGTERM removes the socket and registry record', async (t) => {
  const s = await startServer(t);
  await s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  await s.call('list_claude_sessions');
  const socket = s.record().messagingSocketPath;
  assert.equal(fs.existsSync(socket), true);
  s.child.kill('SIGTERM');
  await s.exited;
  assert.equal(s.record(), undefined);
  assert.equal(fs.existsSync(socket), false);
});

test('missing and contradictory Codex identity cannot register or send to an ambiguous thread', async (t) => {
  const s = await startServer(t, { push: '0' });
  const missing = await s.request('tools/call', { name: 'list_claude_sessions', arguments: {} });
  assert.equal(missing.result.isError, true);
  assert.match(missing.result.content[0].text, /exact Codex thread/);
  assert.equal(s.record(), undefined);
  await s.call('list_claude_sessions');
  const before = s.record();
  const wrong = await s.request('tools/call', {
    name: 'send_to_claude', arguments: { to: 'fake-claude', message: 'must not send' },
    _meta: { threadId: THREAD, 'x-codex-turn-metadata': { thread_id: '0190a1b2-0000-0000-0000-000000000000' } },
  });
  assert.equal(wrong.result.isError, true);
  assert.match(wrong.result.content[0].text, /Conflicting Codex thread IDs/);
  assert.equal(s.claude.frames.length, 0);
  assert.equal(s.record().name, before.name);
  const valid = await s.call('send_to_claude', { to: 'fake-claude', message: 'right session' });
  assert.match(valid.content[0].text, /^Delivered/);
});

test('accepted unread replies survive SIGKILL and duplicate retransmission after restart', async (t) => {
  const first = await startServer(t, { push: '0' });
  await first.call('list_claude_sessions');
  const frame = claudeFrame({ from: socketAddress(first.claude.socketPath), fromName: 'fake-claude', text: 'durable-recovery-marker', msgId: 'durable-message-1' });
  await writeLines(first.record().messagingSocketPath, [frame]);
  const stateFile = path.join(first.config, 'bridge-inbox', `codex-${THREAD}.json`);
  await waitFor(() => fs.existsSync(stateFile) && fs.readFileSync(stateFile, 'utf8').includes('durable-recovery-marker'), { what: 'durable acceptance' });
  first.child.kill('SIGKILL');
  await first.exited;
  const second = await startServer(t, { reuse: first, push: '0' });
  await second.call('list_claude_sessions');
  const recovered = await second.call('read_claude_messages');
  assert.match(recovered.content[0].text, /1 new message[\s\S]*durable-recovery-marker/);
  await writeLines(second.record().messagingSocketPath, [frame]);
  const duplicate = await second.call('read_claude_messages');
  assert.match(duplicate.content[0].text, /No new messages/);
  assert.equal(second.queuedCalls().length, 0);
});

test('another MCP connection for the same exact thread shares its existing relay and inbox', async (t) => {
  const first = await startServer(t, { push: '0' });
  await first.call('list_claude_sessions');
  const second = await startServer(t, { reuse: first, push: '0' });
  const shared = await second.call('list_claude_sessions');
  assert.equal(shared.isError, undefined);
  assert.ok(shared.content[0].text.includes(`bridge:codex:${THREAD}`));
  assert.equal(second.record(), undefined);
  const reply = claudeFrame({ from: socketAddress(first.claude.socketPath), fromName: 'fake-claude', text: 'still-first-owner' });
  await writeLines(first.record().messagingSocketPath, [reply]);
  assert.match((await second.call('read_claude_messages', { wait_seconds: 2 })).content[0].text, /still-first-owner/);
  assert.match((await first.call('read_claude_messages')).content[0].text, /No new messages/);
  second.child.stdin.end();
  assert.equal((await second.exited).code, 0);
  assert.ok(first.record(), 'closing a proxy must preserve the owning relay');
});

test('a shared Codex MCP connection routes secondary UUIDs without rebinding its original owner', async (t) => {
  const s = await startServer(t, { push: '0' });
  await s.call('list_claude_sessions');
  const original = s.record();
  const secondary = '0190a1b2-1111-2222-3333-444444444444';
  const ctrl = sessionControlPath('codex', secondary, { CLAUDE_BRIDGE_SOCKET_DIR: s.socks });
  const stopSecondary = async () => {
    if (!await controlIsLive(ctrl)) return;
    const status = JSON.parse(await callControl(ctrl, { host: 'codex', sessionId: secondary, tool: 'bridge_ping' }));
    await callControl(ctrl, { host: 'codex', sessionId: secondary, tool: 'bridge_stop', ownerPid: status.ownerPid, ownerStart: status.ownerStart });
    await waitFor(() => !fs.existsSync(ctrl), { what: 'secondary test relay shutdown' });
  };
  fixtureCleanup(t).add(stopSecondary);
  try {
  const callFor = async (threadId, name, args = {}) => (await s.request('tools/call', { name, arguments: args, _meta: { threadId } })).result;
  const second = await callFor(secondary, 'list_claude_sessions');
  assert.equal(second.isError, undefined, second.content[0].text);
  assert.ok(second.content[0].text.includes(`bridge:codex:${secondary}`));
  assert.equal(s.record().bridgeSessionId, THREAD);
  assert.equal(s.record().name, original.name);
  const secondRecord = fs.readdirSync(s.registry).filter(name => /^\d+\.json$/.test(name))
    .map(name => JSON.parse(fs.readFileSync(path.join(s.registry, name), 'utf8')))
    .find(record => record.bridgeSessionId === secondary);
  assert.ok(secondRecord);
  assert.notEqual(secondRecord.pid, original.pid);
  const sent = await callFor(secondary, 'send_to_claude', { to: 'fake-claude', message: 'from-secondary-thread' });
  assert.equal(sent.isError, undefined, sent.content[0].text);
  const frame = await waitFor(() => s.claude.frames.find(value => value.type === 'user' && value.message.content.includes('from-secondary-thread')));
  assert.equal(frame.from, socketAddress(secondRecord.messagingSocketPath));
  assert.notEqual(frame.from, socketAddress(original.messagingSocketPath));
  await writeLines(secondRecord.messagingSocketPath, [claudeFrame({ from: socketAddress(s.claude.socketPath), fromName: 'fake-claude', text: 'secondary-only-reply' })]);
  assert.match((await callFor(secondary, 'read_claude_messages', { wait_seconds: 2 })).content[0].text, /secondary-only-reply/);
  assert.match((await s.call('read_claude_messages')).content[0].text, /No new messages/);
  } finally { await stopSecondary(); }
});

test('two real bridge processes negotiate FYI and urgent, preserving sender identity', async (t) => {
  const a=await startServer(t);
  await a.call('list_claude_sessions');
  const other='0190a1b2-0000-0000-0000-000000000000';
  const b=await startServer(t,{reuse:a,thread:other});
  await b.call('list_claude_sessions');
  assert.equal(a.record().bridgeSessionId,THREAD);
  assert.equal(b.record().bridgeSessionId,other);
  const target=`bridge:codex:${other}`;
  const peers=await a.call('list_claude_sessions');
  assert.match(peers.content[0].text,/\[Codex; urgent\/fyi\]/);
  assert.ok(peers.content[0].text.includes(target));
  const silent=await a.call('send_to_claude',{to:target,message:'FYI evidence path',delivery:'fyi'});
  assert.match(silent.content[0].text,/Queued.*silent inbox/);
  await new Promise(r=>setTimeout(r,650));
  assert.equal(b.queuedCalls().length,0);
  const state=path.join(a.config,'bridge-inbox',`codex-${other}.json`);
  assert.equal(JSON.parse(fs.readFileSync(state,'utf8')).messages[0].delivery,'fyi');
  const urgent=await a.call('send_to_claude',{to:target,message:'Please review now',delivery:'urgent'});
  assert.match(urgent.content[0].text,/Queued/);
  const calls=await waitFor(()=>b.queuedCalls().length && b.queuedCalls());
  assert.equal(calls.length,1);
  assert.equal(calls[0][2],other);
  assert.match(calls[0][4],/^\[Peer agent: Codex "[^"]+"; NOT the user; URGENT; reply: "bridge:codex:[^"]+"\]\nPlease review now$/);
  assert.ok(calls[0][4].includes(`bridge:codex:${THREAD}`));
  await waitFor(()=>JSON.parse(fs.readFileSync(state,'utf8')).messages.length===1);
  const read=await b.call('read_claude_messages');
  assert.match(read.content[0].text,/\[Peer agent: Codex "[^"]+"; NOT the user; FYI; reply: "bridge:codex:[^"]+"\]\nFYI evidence path/);
  assert.equal(b.queuedCalls().length,1);
  a.child.stdin.end(); b.child.stdin.end();
  assert.equal((await a.exited).code,0);assert.equal((await b.exited).code,0);
});
