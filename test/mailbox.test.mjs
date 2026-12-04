import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  createMailboxSession, listMailboxSessions, parseMailboxAddress,
  enqueueMailbox, drainMailbox, watchMailbox,
} from '../plugins/claude-bridge/server/mailbox.mjs';
import { createInbox } from '../plugins/claude-bridge/server/inbox.mjs';
import { openInboxStore } from '../plugins/claude-bridge/server/inbox-store.mjs';
import { fixtureCleanup, tempDir, waitFor } from './helpers.mjs';

const UUID = '11223344-5566-7788-99aa-bbccddeeff00';
const OTHER_UUID = '11223344-5566-7788-99aa-bbccddeeff01';
const ADDRESS = `bridge:codex:${UUID}`;
const MODULE = new URL('../plugins/claude-bridge/server/mailbox.mjs', import.meta.url).href;
const INBOX_MODULE = new URL('../plugins/claude-bridge/server/inbox.mjs', import.meta.url).href;
const optionsFor = (t) => ({ env: { CLAUDE_BRIDGE_STATE_DIR: path.join(tempDir(t), 'state') } });
const snapshotFile = (options, host = 'codex', id = UUID) => path.join(options.env.CLAUDE_BRIDGE_STATE_DIR, 'mailboxes', `${host}-${id}.json`);
const message = (id, extra = {}) => ({
  id, from: `bridge:agy:${OTHER_UUID}`, fromName: 'acquisition', senderKind: 'agy', text: `body-${id}`, ...extra,
});
const register = (options, extra = {}) => createMailboxSession({ host: 'codex', sessionId: UUID, name: 'research', cwd: '/project', ...options, ...extra });

test('stable addresses contain an exact host and full UUID, never a folder or PID', () => {
  assert.deepEqual(parseMailboxAddress(ADDRESS.toUpperCase()), { host: 'codex', sessionId: UUID, address: ADDRESS });
  for (const invalid of [undefined, '', 'bridge:codex:123', `bridge:gemini:${UUID}`, `bridge:codex:${UUID}/extra`, ` ${ADDRESS}`, `bridge:codex:${UUID}\n`, 'uds:/tmp/one.sock']) {
    assert.equal(parseMailboxAddress(invalid), undefined);
  }
});

test('registered closed sessions retain stable identity, queued messages and metadata across rename', async (t) => {
  const options = optionsFor(t);
  assert.deepEqual(await listMailboxSessions(options), []);
  for (const host of ['claude', 'codex', 'agy']) {
    const result = await register(options, { host });
    assert.equal(result.address, `bridge:${host}:${UUID}`);
    await enqueueMailbox(result.address, message(host), options);
  }
  const renamed = await register(options, { name: 'renamed', cwd: '/different' });
  assert.equal(renamed.unread, 1);
  assert.equal(renamed.address, ADDRESS);
  const sessions = await listMailboxSessions(options);
  assert.equal(sessions.length, 3);
  assert.deepEqual(sessions.map((session) => session.unread), [1, 1, 1]);
  assert.equal(sessions.find((session) => session.host === 'codex').name, 'renamed');
  const file = snapshotFile(options);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).messages[0].senderKind, 'agy');
});

test('unknown exact targets and malformed input are refused before acceptance', async (t) => {
  const options = optionsFor(t);
  await assert.rejects(enqueueMailbox(ADDRESS, message('unknown'), options), /must register first/);
  assert.equal(fs.existsSync(snapshotFile(options)), false);
  await assert.rejects(register(options, { sessionId: '../wrong' }), /Invalid mailbox address/);
  await assert.rejects(register(options, { cwd: 'relative' }), /absolute path/);
  await register(options);
  for (const bad of [{ id: '' }, { text: '' }, { text: 'bad\0text' }, { senderKind: 'imaginary' }, { delivery: 'someday' }, { from: 'bad\naddress' }]) {
    await assert.rejects(enqueueMailbox(ADDRESS, message('bad', bad), options));
  }
  assert.equal((await listMailboxSessions(options))[0].unread, 0);
});

test('stable sender and message IDs deduplicate before and after drain, with conflicting content refused', async (t) => {
  const options = optionsFor(t);
  await register(options);
  assert.equal((await enqueueMailbox(ADDRESS, message('same'), options)).accepted, true);
  assert.equal((await enqueueMailbox(ADDRESS, message('same'), options)).duplicate, true);
  for (const change of [{ text: 'different' }, { delivery: 'fyi' }, { senderKind: 'claude' }, { fromName: 'another-name' }]) {
    await assert.rejects(enqueueMailbox(ADDRESS, message('same', change), options), /different content or provenance/);
  }
  const received = [];
  assert.deepEqual(await drainMailbox(ADDRESS, (m) => received.push(m), options), { drained: 1, remaining: 0 });
  assert.equal((await enqueueMailbox(ADDRESS, message('same'), options)).duplicate, true);
  assert.equal(received.length, 1);
  await enqueueMailbox(ADDRESS, message('same', { from: `bridge:claude:${UUID}`, senderKind: 'claude' }), options);
  assert.equal((await listMailboxSessions(options))[0].unread, 1);
});

test('receiver rejection and asynchronous callbacks cannot discard queued messages', async (t) => {
  const options = optionsFor(t);
  await register(options);
  await enqueueMailbox(ADDRESS, message('retained'), options);
  await assert.rejects(drainMailbox(ADDRESS, () => { throw new Error('receiver disk failed'); }, options), /receiver disk failed/);
  await assert.rejects(drainMailbox(ADDRESS, async () => { throw new Error('late failure'); }, options), /synchronously/);
  assert.equal((await listMailboxSessions(options))[0].unread, 1);
  const receiver = createInbox({ journalPath: path.join(options.env.CLAUDE_BRIDGE_STATE_DIR, 'receiver.json') });
  t.after(() => receiver.close());
  await drainMailbox(ADDRESS, (m) => receiver.add(m), options);
  assert.equal(receiver.take().messages[0].text, 'body-retained');
});

test('partial receiver failure commits only the synchronously accepted prefix', async (t) => {
  const options = optionsFor(t);
  await register(options);
  for (const id of ['one', 'two', 'three']) await enqueueMailbox(ADDRESS, message(id), options);
  await assert.rejects(drainMailbox(ADDRESS, (m) => { if (m.id === 'two') throw new Error('full receiver'); }, options), /full receiver/);
  const saved = JSON.parse(fs.readFileSync(snapshotFile(options), 'utf8'));
  assert.deepEqual(saved.messages.map((m) => m.id), ['two', 'three']);
  assert.deepEqual(await drainMailbox(ADDRESS, () => {}, { ...options, batchSize: 1 }), { drained: 1, remaining: 1 });
  assert.equal((await enqueueMailbox(ADDRESS, message('one'), options)).duplicate, true);
});

test('watcher drains existing mail and atomic file replacements without polling or duplicate acceptance', async (t) => {
  const options = optionsFor(t);
  await register(options);
  await enqueueMailbox(ADDRESS, message('before-watch', { delivery: 'fyi' }), options);
  const receiver = createInbox({ journalPath: path.join(options.env.CLAUDE_BRIDGE_STATE_DIR, 'receiver.json') });
  const accepted = [];
  const errors = [];
  const watch = watchMailbox(ADDRESS, (m) => { if (receiver.add(m)) accepted.push(m); }, { ...options, batchSize: 1, onError: (err) => errors.push(err) });
  fixtureCleanup(t).add(() => { watch.close(); receiver.close(); });
  await watch.ready;
  assert.equal(accepted[0].delivery, 'fyi');
  await Promise.all(Array.from({ length: 12 }, (_, i) => enqueueMailbox(ADDRESS, message(`live-${i}`), options)));
  await waitFor(() => accepted.length === 13);
  await watch.drain();
  assert.equal((await listMailboxSessions(options))[0].unread, 0);
  assert.equal(errors.length, 0);
  watch.close();
  await enqueueMailbox(ADDRESS, message('after-close'), options);
  assert.equal((await listMailboxSessions(options))[0].unread, 1);
});

function runChild(script) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (x) => { out += x; });
    child.stderr.on('data', (x) => { err += x; });
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolve(out) : reject(new Error(`Child failed (${code ?? signal}): ${err}`)));
  });
}

test('concurrent producers cannot lose or replace another producer\'s messages', async (t) => {
  const options = optionsFor(t);
  await register(options);
  await Promise.all(Array.from({ length: 6 }, (_, producer) => runChild(`
    import { enqueueMailbox } from ${JSON.stringify(MODULE)};
    const options = ${JSON.stringify(options)};
    for (let i = 0; i < 10; i++) {
      await enqueueMailbox(${JSON.stringify(ADDRESS)}, { id: ${JSON.stringify(String(producer))} + '-' + i, from: 'bridge:agy:${OTHER_UUID}', text: 'worker message' }, options);
    }
  `)));
  const state = JSON.parse(fs.readFileSync(snapshotFile(options), 'utf8'));
  assert.equal(state.messages.length, 60);
  assert.equal(new Set(state.messages.map((m) => m.id)).size, 60);
  assert.equal(state.receipts.length, 60);
});

test('concurrent drainers serialize acceptance and remove each queued message once', async (t) => {
  const options = optionsFor(t);
  await register(options);
  for (let i = 0; i < 18; i++) await enqueueMailbox(ADDRESS, message(`ordered-${i}`), options);
  const log = path.join(options.env.CLAUDE_BRIDGE_STATE_DIR, 'accepted.jsonl');
  await Promise.all(Array.from({ length: 3 }, () => runChild(`
    import fs from 'node:fs';
    import { drainMailbox } from ${JSON.stringify(MODULE)};
    for (;;) {
      const result = await drainMailbox(${JSON.stringify(ADDRESS)}, (m) => {
        fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(m.id) + '\\n', { mode: 0o600 });
      }, { ...${JSON.stringify(options)}, batchSize: 2 });
      if (!result.remaining) break;
    }
  `)));
  const accepted = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(accepted, Array.from({ length: 18 }, (_, i) => `ordered-${i}`));
  assert.equal((await listMailboxSessions(options))[0].unread, 0);
});

test('closing a watcher while its transaction waits cannot consume later mail', async (t) => {
  const options = optionsFor(t);
  await register(options);
  await enqueueMailbox(ADDRESS, message('left-unread'), options);
  const owned = openInboxStore(snapshotFile(options), { maxBytes: 16 * 1024 * 1024 });
  let calls = 0;
  const watcher = watchMailbox(ADDRESS, () => { calls++; }, options);
  watcher.close();
  owned.close();
  await assert.rejects(watcher.ready, /watcher is closed/);
  assert.equal(calls, 0);
  assert.equal((await listMailboxSessions(options))[0].unread, 1);
});

test('SIGKILL after receiver persistence replays the same ID without a duplicate inbox delivery', async (t) => {
  const options = optionsFor(t);
  await register(options);
  await enqueueMailbox(ADDRESS, message('crash-boundary'), options);
  const journal = path.join(options.env.CLAUDE_BRIDGE_STATE_DIR, 'receiver.json');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { drainMailbox } from ${JSON.stringify(MODULE)};
    import { createInbox } from ${JSON.stringify(INBOX_MODULE)};
    const inbox = createInbox({ journalPath: ${JSON.stringify(journal)} });
    await drainMailbox(${JSON.stringify(ADDRESS)}, (m) => {
      inbox.add(m);
      process.kill(process.pid, 'SIGKILL');
    }, ${JSON.stringify(options)});
  `], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal((await listMailboxSessions(options))[0].unread, 1);
  const receiver = createInbox({ journalPath: journal });
  t.after(() => receiver.close());
  const added = [];
  await drainMailbox(ADDRESS, (m) => added.push(receiver.add(m)), options);
  assert.deepEqual(added, [false]);
  assert.equal(receiver.take().messages.length, 1);
  assert.equal((await listMailboxSessions(options))[0].unread, 0);
});

test('capacity and byte bounds reject new mail without evicting unread messages or dedup receipts', async (t) => {
  const options = { ...optionsFor(t), maxMessages: 2, maxReceipts: 2, maxBytes: 2048 };
  await register(options);
  await enqueueMailbox(ADDRESS, message('one'), options);
  await enqueueMailbox(ADDRESS, message('two'), options);
  await assert.rejects(enqueueMailbox(ADDRESS, message('three'), options), /Mailbox is full/);
  await drainMailbox(ADDRESS, () => {}, { ...options, batchSize: 1 });
  await assert.rejects(enqueueMailbox(ADDRESS, message('huge', { text: 'x'.repeat(2000) }), options), /exceeds/);
  await enqueueMailbox(ADDRESS, message('three'), options);
  assert.equal((await enqueueMailbox(ADDRESS, message('two'), options)).duplicate, true);
  const state = JSON.parse(fs.readFileSync(snapshotFile(options), 'utf8'));
  assert.deepEqual(state.messages.map((m) => m.id), ['two', 'three']);
  assert.equal(state.receipts.length, 2);
});

test('a failed atomic write preserves the prior queue and provides no acceptance', async (t) => {
  const options = optionsFor(t);
  await register(options);
  await enqueueMailbox(ADDRESS, message('before'), options);
  const original = fs.readFileSync(snapshotFile(options), 'utf8');
  const mock = t.mock.method(fs, 'renameSync', () => { throw new Error('disk rename failed'); });
  await assert.rejects(enqueueMailbox(ADDRESS, message('failed'), options), /disk rename failed/);
  mock.mock.restore();
  assert.equal(fs.readFileSync(snapshotFile(options), 'utf8'), original);
  assert.equal(fs.readdirSync(path.dirname(snapshotFile(options))).some((file) => file.endsWith('.tmp')), false);
});

test('lock contention retries only acquisition and respects a bounded deadline', async (t) => {
  const options = optionsFor(t);
  await register(options);
  const owned = openInboxStore(snapshotFile(options), { maxBytes: 16 * 1024 * 1024 });
  t.after(() => owned.close());
  await assert.rejects(enqueueMailbox(ADDRESS, message('busy'), { ...options, lockTimeoutMs: 30 }), /Mailbox is busy/);
  const waiting = enqueueMailbox(ADDRESS, message('after-release'), options);
  owned.close();
  assert.equal((await waiting).accepted, true);
  assert.equal((await listMailboxSessions(options))[0].unread, 1);
});

test('unsafe file types, permissions, corrupt state and mismatched identity fail visibly', async (t) => {
  const options = optionsFor(t);
  await register(options);
  const file = snapshotFile(options);
  const original = fs.readFileSync(file, 'utf8');
  fs.chmodSync(file, 0o644);
  await assert.rejects(listMailboxSessions(options), /private regular file/);
  await assert.rejects(enqueueMailbox(ADDRESS, message('unsafe'), options), /private regular file/);
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, '{broken');
  await assert.rejects(listMailboxSessions(options), /Corrupt mailbox/);
  await assert.rejects(register(options), /Corrupt mailbox/);
  const wrong = JSON.parse(original);
  wrong.session.sessionId = OTHER_UUID;
  fs.writeFileSync(file, JSON.stringify(wrong));
  await assert.rejects(enqueueMailbox(ADDRESS, message('wrong'), options), /Invalid mailbox/);
  fs.writeFileSync(file, original);
  const copy = `${file}.original`;
  fs.renameSync(file, copy);
  fs.symlinkSync(copy, file);
  await assert.rejects(listMailboxSessions(options));
  await assert.rejects(enqueueMailbox(ADDRESS, message('link'), options));
  fs.unlinkSync(file);
  fs.linkSync(copy, file);
  await assert.rejects(listMailboxSessions(options), /private regular file/);
  fs.unlinkSync(file);
  fs.renameSync(copy, file);
  const dir = path.dirname(file);
  fs.chmodSync(dir, 0o755);
  await assert.rejects(listMailboxSessions(options), /private/);
  fs.chmodSync(dir, 0o700);
});

test('watch initialization and acceptance failures are observable and leave mail queued', async (t) => {
  const options = optionsFor(t);
  const missingErrors = [];
  const missing = watchMailbox(ADDRESS, () => {}, { ...options, onError: (err) => missingErrors.push(err) });
  await assert.rejects(missing.ready, /must register first/);
  missing.close();
  assert.ok(missingErrors.length);
  await register(options);
  await enqueueMailbox(ADDRESS, message('recover'), options);
  const errors = [];
  const blocked = watchMailbox(ADDRESS, () => { throw new Error('inbox unavailable'); }, { ...options, onError: (err) => errors.push(err) });
  fixtureCleanup(t).add(() => blocked.close());
  await assert.rejects(blocked.ready, /inbox unavailable/);
  assert.ok(errors.length);
  assert.equal((await listMailboxSessions(options))[0].unread, 1);
});

test('a full receiver resumes offline backlog after manual reads without any new send', async (t) => {
  const options = optionsFor(t);
  await register(options);
  let watcher;
  let attempts = 0;
  const errors = [];
  const receiver = createInbox({ maxMessages: 1, journalPath: path.join(options.env.CLAUDE_BRIDGE_STATE_DIR, 'receiver.json'),
    onSpaceAvailable: () => watcher?.drain(), onPushError: err => errors.push(err),
  });
  receiver.add(message('resident'));
  for (const id of ['offline-one', 'offline-two']) await enqueueMailbox(ADDRESS, message(id), options);
  watcher = watchMailbox(ADDRESS, incoming => { attempts++; return receiver.add(incoming); }, { ...options, onError: err => errors.push(err.message) });
  fixtureCleanup(t).add(() => { watcher.close(); receiver.close(); });
  await assert.rejects(watcher.ready, /Inbox is full/);
  assert.equal((await listMailboxSessions(options))[0].unread, 2);
  const blockedAttempts = attempts;
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(attempts, blockedAttempts, 'a full receiver must not cause a retry loop');
  const read = [receiver.take().messages[0].id];
  await waitFor(() => receiver.status().unread === 1);
  await waitFor(async () => (await listMailboxSessions(options))[0].unread === 1);
  await new Promise(resolve => setTimeout(resolve, 25));
  const blockedAgain = attempts;
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(attempts, blockedAgain, 'no retry loop after accepting a partial backlog');
  read.push(receiver.take().messages[0].id);
  await waitFor(() => receiver.status().unread === 1);
  await waitFor(async () => (await listMailboxSessions(options))[0].unread === 0);
  read.push(receiver.take().messages[0].id);
  assert.deepEqual(read, ['resident', 'offline-one', 'offline-two']);
});

test('a full receiver resumes offline backlog after each native push commits without a new send', async (t) => {
  const options = optionsFor(t);
  await register(options);
  let watcher;
  let attempts = 0;
  const releases = [];
  const pushes = [];
  const receiver = createInbox({ maxMessages: 1, debounceMs: 1,
    journalPath: path.join(options.env.CLAUDE_BRIDGE_STATE_DIR, 'receiver.json'),
    push: batch => new Promise(resolve => { releases.push(() => { pushes.push(batch.map(m => m.id)); resolve(); }); }),
    onSpaceAvailable: () => watcher?.drain(),
  });
  receiver.add(message('resident'));
  await waitFor(() => releases.length === 1);
  for (const id of ['offline-one', 'offline-two']) await enqueueMailbox(ADDRESS, message(id), options);
  watcher = watchMailbox(ADDRESS, incoming => { attempts++; return receiver.add(incoming); }, options);
  fixtureCleanup(t).add(() => { watcher.close(); receiver.close(); });
  await assert.rejects(watcher.ready, /Inbox is full/);
  const blockedAttempts = attempts;
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(attempts, blockedAttempts);
  releases[0]();
  await waitFor(() => releases.length === 2);
  releases[1]();
  await waitFor(() => releases.length === 3);
  releases[2]();
  await waitFor(() => receiver.status().pushing === 0 && receiver.status().unread === 0);
  await waitFor(async () => (await listMailboxSessions(options))[0].unread === 0);
  assert.deepEqual(pushes, [['resident'], ['offline-one'], ['offline-two']]);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(releases.length, 3);
});

test('capacity freed during a rejecting drain is not lost before that drain settles', async (t) => {
  const options = optionsFor(t);
  await register(options);
  let watcher;
  const receiver = createInbox({ maxMessages: 1,
    journalPath: path.join(options.env.CLAUDE_BRIDGE_STATE_DIR, 'receiver.json'),
    onSpaceAvailable: () => watcher?.drain(),
  });
  receiver.add(message('resident'));
  await enqueueMailbox(ADDRESS, message('waiting'), options);
  watcher = watchMailbox(ADDRESS, incoming => receiver.add(incoming), options);
  fixtureCleanup(t).add(() => { watcher.close(); receiver.close(); });
  // The initial drain has synchronously encountered backpressure but its
  // rejected promise has not yet settled. This read must schedule a fresh drain.
  assert.equal(receiver.take({ autoOnly: true }).messages[0].id, 'resident');
  await assert.rejects(watcher.ready, /Inbox is full/);
  await waitFor(() => receiver.status().unread === 1, { what: 'drain after concurrent capacity notification' });
  assert.equal(receiver.take({ autoOnly: true }).messages[0].id, 'waiting');
  assert.equal((await listMailboxSessions(options))[0].unread, 0);
});
