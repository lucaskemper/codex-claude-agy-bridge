import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInbox } from '../plugins/claude-bridge/server/inbox.mjs';
import { formatPush } from '../plugins/claude-bridge/server/message.mjs';
import { tempDir, waitFor } from './helpers.mjs';

const msg = (text) => ({ id: text, from: 'uds:/tmp/c.sock', fromName: 'main', text, ts: 0 });

test('messages are pushed in one batch after the debounce', async () => {
  const pushed = [];
  const inbox = createInbox({ push: async (batch) => pushed.push(batch.map((m) => m.text)), debounceMs: 30 });
  inbox.add(msg('a'));
  inbox.add(msg('b'));
  await waitFor(() => pushed.length === 1, { what: 'push' });
  assert.deepEqual(pushed, [['a', 'b']]);
  const taken = inbox.take();
  assert.deepEqual(taken.messages, []);
  assert.equal(taken.pushedSinceRead, 2);
  assert.equal(inbox.take().pushedSinceRead, 0);
  inbox.close();
});

test('a waiting read gets the message and nothing is pushed', async () => {
  const pushed = [];
  const inbox = createInbox({ push: async (batch) => pushed.push(batch), debounceMs: 30 });
  const reading = inbox.wait(5);
  setTimeout(() => inbox.add(msg('reply')), 20);
  const { messages } = await reading;
  assert.deepEqual(messages.map((m) => m.text), ['reply']);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(pushed.length, 0);
  inbox.close();
});

test('a read during the debounce takes the message before it is pushed', async () => {
  const pushed = [];
  const inbox = createInbox({ push: async (batch) => pushed.push(batch), debounceMs: 50 });
  inbox.add(msg('quick'));
  assert.deepEqual(inbox.take().messages.map((m) => m.text), ['quick']);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(pushed.length, 0);
  inbox.close();
});

test('a failed push leaves the messages unread', async () => {
  const errors = [];
  const inbox = createInbox({ push: async () => { throw new Error('no thread'); }, debounceMs: 10, onPushError: (e) => errors.push(e) });
  inbox.add(msg('kept'));
  await waitFor(() => errors.length === 1, { what: 'push error' });
  assert.equal(inbox.status().lastPushError, 'no thread');
  assert.equal(inbox.status().unread, 1);
  assert.deepEqual(inbox.take().messages.map((m) => m.text), ['kept']);
  inbox.close();
});

test('without push, messages wait for a read; notices come along', async () => {
  const inbox = createInbox({ push: null });
  inbox.add(msg('x'));
  inbox.notice('Your message to "main" is now expired.');
  await new Promise((r) => setTimeout(r, 30));
  const taken = inbox.take();
  assert.deepEqual(taken.messages.map((m) => m.text), ['x']);
  assert.deepEqual(taken.notices, ['Your message to "main" is now expired.']);
  assert.deepEqual(inbox.take(), { messages: [], notices: [], pushedSinceRead: 0 });
  inbox.close();
});

test('wait times out empty, and stops early when aborted', async () => {
  const inbox = createInbox({ push: null });
  const started = Date.now();
  assert.deepEqual((await inbox.wait(0.05)).messages, []);
  assert.ok(Date.now() - started >= 40);

  const controller = new AbortController();
  const reading = inbox.wait(30, controller.signal);
  setTimeout(() => controller.abort(), 20);
  assert.deepEqual((await reading).messages, []);
  assert.equal(inbox.status().waiting, 0);
  inbox.close();
});

test('a read during a push reports in flight, never successful delivery', async () => {
  let release;
  const inbox = createInbox({ push: () => new Promise((r) => (release = r)), debounceMs: 10 });
  inbox.add(msg('in flight'));
  await waitFor(() => release, { what: 'push start' });
  const taken = inbox.take();
  assert.deepEqual(taken.messages, []);
  assert.equal(taken.pushedSinceRead, 0);
  assert.equal(taken.pushing, 1);
  release();
  await waitFor(() => inbox.status().pushing === 0, { what: 'push completion' });
  assert.equal(inbox.take().pushedSinceRead, 1);
  inbox.close();
});

test('a read waiting during a failed push receives the original message once', async () => {
  let reject;
  const inbox = createInbox({ push: () => new Promise((_, r) => (reject = r)), debounceMs: 1 });
  inbox.add(msg('retry'));
  await waitFor(() => reject);
  const reading = inbox.wait(2);
  reject(new Error('host unavailable'));
  assert.deepEqual((await reading).messages.map((m) => m.text), ['retry']);
  assert.deepEqual(inbox.take().messages, []);
  inbox.close();
});

test('pushes are serialized and messages arriving during one remain ordered', async () => {
  const batches = [];
  const releases = [];
  const inbox = createInbox({ push: (batch) => {
    batches.push(batch.map((m) => m.text));
    return new Promise((r) => releases.push(r));
  }, debounceMs: 1 });
  inbox.add(msg('first'));
  await waitFor(() => releases.length === 1);
  inbox.add(msg('second'));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(releases.length, 1);
  releases[0]();
  await waitFor(() => releases.length === 2);
  assert.deepEqual(batches, [['first'], ['second']]);
  releases[1]();
  await waitFor(() => inbox.status().pushing === 0);
  assert.equal(inbox.take().pushedSinceRead, 2);
  inbox.close();
});

test('cancelled readers never consume a message whose response will be suppressed', async () => {
  const inbox = createInbox({ push: null });
  const controller = new AbortController();
  const reading = inbox.wait(30, controller.signal);
  inbox.add(msg('still here'));
  controller.abort();
  assert.deepEqual((await reading).messages, []);
  assert.deepEqual(inbox.take().messages.map((m) => m.text), ['still here']);
  inbox.close();
});

test('a cancelled waiter resumes automatic delivery of its unconsumed message', async () => {
  const pushed = [];
  const inbox = createInbox({ push: async (batch) => pushed.push(batch), debounceMs: 1 });
  const controller = new AbortController();
  const reading = inbox.wait(30, controller.signal);
  inbox.add(msg('push after cancellation'));
  controller.abort();
  assert.deepEqual((await reading).messages, []);
  await waitFor(() => pushed.length === 1);
  assert.equal(pushed[0][0].text, 'push after cancellation');
  inbox.close();
});

test('delivery notice memory is bounded with explicit overflow reporting', async () => {
  const inbox = createInbox({ push: null });
  for (let i = 0; i < 1100; i++) inbox.notice('update');
  assert.equal(inbox.status().notices, 1001);
  const updates = inbox.take().notices;
  assert.equal(updates.length, 1001);
  assert.match(updates.at(-1), /100 additional delivery updates.*not retained/);
  inbox.notice('x'.repeat(100_000));
  assert.equal(inbox.status().notices, 1);
  assert.match((await inbox.wait(60)).notices[0], /1 additional delivery updates/);
  assert.equal(inbox.status().notices, 0);
  inbox.close();
});

test('uncertain host delivery remains readable and new arrivals never automatically retry it', async () => {
  const pushed = [];
  const inbox = createInbox({ push: async (batch) => {
    pushed.push(batch.map((m) => m.text));
    if (pushed.length === 1) throw Object.assign(new Error('host queue timed out'), { deliveryUncertain: true });
  }, debounceMs: 1 });
  inbox.add(msg('uncertain'));
  await waitFor(() => inbox.status().unconfirmed === 1);
  inbox.add(msg('new'));
  await waitFor(() => pushed.length === 2 && inbox.status().pushing === 0);
  assert.deepEqual(pushed, [['uncertain'], ['new']]);
  const read = inbox.take();
  assert.deepEqual(read.messages.map((m) => m.text), ['uncertain']);
  assert.equal(read.unconfirmed, 1);
  assert.equal(read.pushedSinceRead, 1);
  inbox.close();
});

test('new arrivals during an uncertain push continue without retrying the uncertain batch', async () => {
  const pushes = [];
  let reject;
  const inbox = createInbox({ debounceMs: 1, push: (batch) => {
    pushes.push(batch.map((m) => m.text));
    return pushes.length === 1 ? new Promise((_, r) => (reject = r)) : Promise.resolve();
  } });
  inbox.add(msg('first'));
  await waitFor(() => reject);
  inbox.add(msg('second'));
  reject(Object.assign(new Error('unknown'), { deliveryUncertain: true }));
  await waitFor(() => pushes.length === 2 && inbox.status().pushing === 0);
  assert.deepEqual(pushes, [['first'], ['second']]);
  assert.deepEqual(inbox.take().messages.map((m) => m.text), ['first']);
  inbox.close();
});

const inboxFile = (t) => path.join(tempDir(t), 'state', 'codex-thread.json');

test('durable acceptance, restart recovery, completed reads and deduplication', (t) => {
  const file = inboxFile(t);
  const first = createInbox({ push: null, journalPath: file });
  assert.equal(first.add(msg('one')), true);
  // The accepted message is already on disk before add returns.
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).messages[0].text, 'one');
  assert.equal(first.add(msg('one')), false);
  assert.throws(() => first.add({ ...msg('one'), text: 'different' }), /different content/);
  first.close();
  const recovered = createInbox({ push: null, journalPath: file });
  assert.equal(recovered.add(msg('one')), false);
  assert.deepEqual(recovered.take().messages.map((m) => m.text), ['one']);
  recovered.close();
  const complete = createInbox({ push: null, journalPath: file });
  assert.equal(complete.add(msg('one')), false);
  assert.deepEqual(complete.take().messages, []);
  complete.close();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
});

test('recovered pending messages push once and successful completion is persisted', async (t) => {
  const file = inboxFile(t);
  const original = createInbox({ push: null, journalPath: file });
  original.add(msg('replay'));
  original.close();
  const pushes = [];
  const recovered = createInbox({ journalPath: file, push: async (batch) => pushes.push(batch), debounceMs: 1 });
  await waitFor(() => pushes.length === 1 && recovered.status().pushing === 0);
  assert.equal(pushes[0][0].text, 'replay');
  recovered.close();
  const next = createInbox({ push: null, journalPath: file });
  assert.deepEqual(next.take().messages, []);
  assert.equal(next.add(msg('replay')), false);
  next.close();
});

test('failed push survives restart and shutdown during push preserves pending recovery', async (t) => {
  const file = inboxFile(t);
  const first = createInbox({ journalPath: file, push: async () => { throw new Error('offline'); }, debounceMs: 1 });
  first.add(msg('saved'));
  await waitFor(() => first.status().lastPushError);
  first.close();
  let release;
  const second = createInbox({ journalPath: file, push: () => new Promise((r) => (release = r)), debounceMs: 1 });
  await waitFor(() => release);
  second.close();
  const third = createInbox({ journalPath: file, push: null });
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(third.take().messages.map((m) => m.text), ['saved']);
  third.close();
});

test('one session has one writer, persistence cannot switch session or adopt unpersisted messages', (t) => {
  const file = inboxFile(t);
  const first = createInbox({ push: null });
  first.enablePersistence(file);
  first.enablePersistence(file);
  assert.throws(() => createInbox({ journalPath: file }), /already open/);
  assert.throws(() => first.enablePersistence(`${file}.other`), /rebind/);
  first.close();
  const next = createInbox({ journalPath: file });
  next.close();
  const used = createInbox({ push: null });
  used.add(msg('volatile'));
  assert.throws(() => used.enablePersistence(file), /before accepting/);
  used.close();
});

test('crashed owner lock is reclaimed and its accepted messages recover', (t) => {
  const file = inboxFile(t);
  const module = new URL('../plugins/claude-bridge/server/inbox.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createInbox } from ${JSON.stringify(module)};
    const inbox = createInbox({ push: null, journalPath: ${JSON.stringify(file)} });
    inbox.add(${JSON.stringify(msg('crash saved'))});
    process.exit(42);
  `], { encoding: 'utf8' });
  assert.equal(child.status, 42, child.stderr);
  assert.equal(fs.readdirSync(`${file}.locks`).length, 1);
  const recovered = createInbox({ push: null, journalPath: file });
  assert.deepEqual(recovered.take().messages.map((m) => m.text), ['crash saved']);
  recovered.close();
  assert.deepEqual(fs.readdirSync(`${file}.locks`), []);
});

test('SIGKILL during a host push preserves the accepted message', async (t) => {
  const file = inboxFile(t);
  const module = new URL('../plugins/claude-bridge/server/inbox.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createInbox } from ${JSON.stringify(module)};
    const inbox = createInbox({ journalPath: ${JSON.stringify(file)}, debounceMs: 1,
      push: () => { process.stdout.write('pushing'); return new Promise(() => {}); } });
    inbox.add(${JSON.stringify(msg('interrupted'))});
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise((r) => child.once('exit', r));
  let output = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  await waitFor(() => output.includes('pushing'), { what: `host push (${stderr})` });
  child.kill('SIGKILL');
  await exited;
  const recovered = createInbox({ journalPath: file, push: null });
  assert.deepEqual(recovered.take().messages.map((m) => m.text), ['interrupted']);
  recovered.close();
});

test('capacity and byte limits reject incoming messages without dropping accepted ones', (t) => {
  const file = inboxFile(t);
  const inbox = createInbox({ journalPath: file, push: null, maxMessages: 1 });
  inbox.add(msg('accepted'));
  assert.throws(() => inbox.add(msg('excess')), /full/);
  assert.deepEqual(inbox.take().messages.map((m) => m.text), ['accepted']);
  inbox.close();
  const small = createInbox({ push: null, maxBytes: 512 });
  assert.throws(() => small.add({ ...msg('large'), text: 'x'.repeat(1000) }), /byte limit/);
  assert.equal(small.status().unread, 0);
  small.close();
});

test('dedup history is bounded without evicting pending messages', (t) => {
  const file = inboxFile(t);
  const inbox = createInbox({ journalPath: file, push: null, maxMessages: 2, maxReceipts: 2 });
  inbox.add(msg('old'));
  inbox.take();
  inbox.add(msg('pending'));
  inbox.add(msg('new'));
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.receipts.length, 2);
  assert.equal(inbox.add(msg('pending')), false);
  inbox.close();
});

test('corrupt or inconsistent state is rejected without overwriting evidence', (t) => {
  const file = inboxFile(t);
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  for (const text of ['{"version":1,', JSON.stringify({ version: 1, messages: [msg('lost')], receipts: [] }), JSON.stringify({ version: 999, messages: [], receipts: [] })]) {
    fs.writeFileSync(file, text, { mode: 0o600 });
    assert.throws(() => createInbox({ journalPath: file }), /[Cc]orrupt|[Ii]nvalid/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.deepEqual(fs.readdirSync(`${file}.locks`), []);
  }
});

test('unsafe directory, symlink, hardlink and broad file permissions are rejected', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'state.json');
  const outside = path.join(dir, 'outside');
  fs.writeFileSync(outside, 'untouched', { mode: 0o600 });
  fs.symlinkSync(outside, file);
  assert.throws(() => createInbox({ journalPath: file }), /ELOOP|symbolic|regular file/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
  fs.unlinkSync(file);
  fs.linkSync(outside, file);
  assert.throws(() => createInbox({ journalPath: file }), /regular file/);
  fs.unlinkSync(file);
  fs.writeFileSync(file, '{}', { mode: 0o644 });
  assert.throws(() => createInbox({ journalPath: file }), /private regular/);
  fs.unlinkSync(file);
  fs.chmodSync(dir, 0o755);
  assert.throws(() => createInbox({ journalPath: file }), /private directory/);
});

test('write failures never accept new messages or consume existing unread ones', (t) => {
  const file = inboxFile(t);
  const inbox = createInbox({ journalPath: file, push: null });
  inbox.add(msg('safe'));
  const before = fs.readFileSync(file, 'utf8');
  const outside = path.join(path.dirname(file), 'outside');
  fs.writeFileSync(outside, before, { mode: 0o600 });
  fs.unlinkSync(file);
  fs.symlinkSync(outside, file);
  assert.throws(() => inbox.add(msg('rejected')));
  assert.throws(() => inbox.take());
  assert.equal(inbox.status().unread, 1);
  assert.equal(fs.readFileSync(outside, 'utf8'), before);
  fs.unlinkSync(file);
  fs.writeFileSync(file, before, { mode: 0o600 });
  assert.deepEqual(inbox.take().messages.map((m) => m.text), ['safe']);
  inbox.close();
});

test('a failed durable completion after host acceptance never automatically resends that batch', async (t) => {
  const file = inboxFile(t);
  const pushes = [];
  let release;
  const inbox = createInbox({ journalPath: file, debounceMs: 1, push: (batch) => {
    pushes.push(batch.map((m) => m.text));
    return pushes.length === 1 ? new Promise((r) => (release = r)) : Promise.resolve();
  } });
  inbox.add(msg('host accepted'));
  await waitFor(() => release);
  const accepted = fs.readFileSync(file, 'utf8');
  fs.chmodSync(file, 0o644); // make durable completion fail after the external host succeeded
  release();
  await waitFor(() => inbox.status().unconfirmed === 1);
  assert.equal(fs.readFileSync(file, 'utf8'), accepted);
  fs.chmodSync(file, 0o600);
  inbox.add(msg('next'));
  await waitFor(() => pushes.length === 2 && inbox.status().pushing === 0);
  assert.deepEqual(pushes, [['host accepted'], ['next']]);
  assert.equal(inbox.take().unconfirmed, 1);
  inbox.close();
});

test('a malformed FIFO snapshot fails promptly instead of blocking startup', (t) => {
  const file = inboxFile(t);
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  const result = spawnSync('mkfifo', ['-m', '600', file], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.throws(() => createInbox({ journalPath: file }), /regular file/);
});

test('a stale lock from a reused PID is pruned without removing any live owner', (t) => {
  const file = inboxFile(t);
  fs.mkdirSync(`${file}.locks`, { recursive: true, mode: 0o700 });
  const stale = `${process.pid}-${'0'.repeat(32)}-11111111-2222-3333-4444-555555555555.lock`;
  fs.writeFileSync(path.join(`${file}.locks`, stale), '', { mode: 0o600 });
  const inbox = createInbox({ journalPath: file, push: null });
  assert.equal(fs.existsSync(path.join(`${file}.locks`, stale)), false);
  assert.equal(fs.readdirSync(`${file}.locks`).length, 1);
  assert.throws(() => createInbox({ journalPath: file }), /already open/);
  assert.equal(fs.readdirSync(`${file}.locks`).length, 1);
  inbox.close();
});

test('FYI stays silent even when normal or urgent messages are pushed', async (t) => {
  const file = inboxFile(t);
  const pushes = [];
  const inbox = createInbox({ journalPath: file, debounceMs: 30, push: async (batch) => pushes.push(batch.map(m => m.text)) });
  t.after(() => inbox.close());
  inbox.add({ ...msg('silent'), delivery: 'fyi', senderKind: 'agy' });
  await new Promise(r => setTimeout(r, 80));
  assert.deepEqual(pushes, []);
  inbox.add(msg('normal'));
  await waitFor(() => pushes.length === 1 && inbox.status().pushing === 0);
  inbox.add({ ...msg('urgent'), delivery: 'urgent' });
  await waitFor(() => pushes.length === 2 && inbox.status().pushing === 0);
  assert.deepEqual(pushes, [['normal'], ['urgent']]);
  const [saved] = JSON.parse(fs.readFileSync(file, 'utf8')).messages;
  assert.equal(saved.delivery, 'fyi');
  assert.equal(saved.senderKind, 'agy');
  assert.deepEqual(inbox.take().messages.map(m => m.text), ['silent']);
});

test('urgent preempts a normal debounce but does not duplicate in-flight messages', async (t) => {
  const pushes = [];
  const release = [];
  const inbox = createInbox({ debounceMs: 2000, push: batch => {
    pushes.push(batch.map(m => m.text)); return new Promise(r => release.push(r));
  }});
  t.after(() => inbox.close());
  inbox.add(msg('normal waiting'));
  inbox.add({ ...msg('urgent first'), delivery: 'urgent' });
  await waitFor(() => pushes.length === 1, { timeoutMs: 1000 });
  assert.deepEqual(pushes, [['normal waiting', 'urgent first']]);
  inbox.add({ ...msg('urgent next'), delivery: 'urgent' });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(pushes.length, 1);
  release[0]();
  await waitFor(() => pushes.length === 2, { timeoutMs: 1000 });
  assert.deepEqual(pushes[1], ['urgent next']);
  release[1]();
  await waitFor(() => inbox.status().pushing === 0);
  assert.equal(inbox.take().pushedSinceRead, 3);
});

test('FYI survives an abrupt process exit without automatic wakeup after restart', async (t) => {
  const file = inboxFile(t);
  const module = new URL('../plugins/claude-bridge/server/inbox.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createInbox } from ${JSON.stringify(module)};
    const inbox = createInbox({ journalPath: ${JSON.stringify(file)}, push: () => { process.exit(99); } });
    inbox.add(${JSON.stringify({...msg('silent crash'), delivery:'fyi', senderKind:'codex'})});
    process.exit(42);
  `], {encoding:'utf8'});
  assert.equal(child.status, 42, child.stderr);
  const pushes=[];
  const recovered=createInbox({ journalPath:file, debounceMs:1, push:async batch=>pushes.push(batch) });
  t.after(()=>recovered.close());
  await new Promise(r=>setTimeout(r,40));
  assert.deepEqual(pushes,[]);
  assert.equal(recovered.add({...msg('silent crash'),delivery:'fyi'}),false);
  assert.throws(()=>recovered.add(msg('silent crash')), /different content/);
  const [m]=recovered.take().messages;
  assert.equal(m.senderKind,'codex');
  assert.equal(m.delivery,'fyi');
  assert.equal(m.text,'silent crash');
});

test('a waiting explicit read receives FYI without a new automatic push', async (t) => {
  const pushes=[];
  const inbox=createInbox({push:async batch=>pushes.push(batch),debounceMs:1});
  t.after(()=>inbox.close());
  const read=inbox.wait(2);
  inbox.add({...msg('wanted FYI'),delivery:'fyi'});
  assert.equal((await read).messages[0].delivery,'fyi');
  await new Promise(r=>setTimeout(r,30));
  assert.deepEqual(pushes,[]);
});

test('invalid modes fail before persistence and normal hashes stay backward compatible', (t) => {
  const file=inboxFile(t);
  const inbox=createInbox({journalPath:file,push:null});
  t.after(()=>inbox.close());
  assert.throws(()=>inbox.add({...msg('bad'),delivery:'invalid'}),/delivery must be/);
  assert.equal(inbox.status().unread,0);
  inbox.add(msg('normal old'));
  assert.equal(inbox.add({...msg('normal old'),delivery:'normal'}),false);
});

test('urgent arriving during a definite failed push gets one new attempt', async(t)=>{
 const pushes=[];let reject;
 const inbox=createInbox({debounceMs:1,push:batch=>{
  pushes.push(batch.map(m=>m.text));
  return pushes.length===1?new Promise((_,r)=>reject=r):Promise.resolve();
 }});
 t.after(()=>inbox.close());
 inbox.add(msg('old'));
 await waitFor(()=>reject);
 inbox.add({...msg('urgent'),delivery:'urgent'});
 reject(new Error('host unavailable'));
 await waitFor(()=>pushes.length===2 && inbox.status().pushing===0);
 assert.deepEqual(pushes,[['old'],['old','urgent']]);
});

test('bounded pushes include UTF-8, provenance and separators and drain sequentially', async (t) => {
  const messages = [
    { ...msg('one'), text: '🙂'.repeat(10) },
    { ...msg('two'), text: 'é'.repeat(10) },
    { ...msg('three'), text: 'ASCII'.repeat(10) },
  ];
  const pushSize = (batch) => Buffer.byteLength(formatPush(batch));
  const maxPushBytes = pushSize(messages.slice(0, 2));
  assert.ok(formatPush(messages.slice(0, 2)).length < maxPushBytes);
  assert.ok(pushSize(messages) > maxPushBytes);
  const batches = [];
  const releases = [];
  const inbox = createInbox({ debounceMs: 1, pushSize, maxPushBytes, push: (batch) => {
    assert.ok(pushSize(batch) <= maxPushBytes);
    batches.push(batch.map((m) => m.id));
    return new Promise((resolve) => releases.push(resolve));
  } });
  t.after(() => inbox.close());
  for (const message of messages) inbox.add(message);
  await waitFor(() => releases.length === 1);
  assert.deepEqual(batches, [['one', 'two']]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(releases.length, 1);
  releases[0]();
  await waitFor(() => releases.length === 2);
  assert.deepEqual(batches, [['one', 'two'], ['three']]);
  releases[1]();
  await waitFor(() => inbox.status().pushing === 0);
  assert.equal(inbox.take().pushedSinceRead, 3);
});

test('an oversized first message stays readable without blocking later eligible messages', async (t) => {
  const batches = [];
  const inbox = createInbox({ debounceMs: 1, maxPushBytes: 200,
    pushSize: (batch) => Buffer.byteLength(formatPush(batch)),
    push: async (batch) => batches.push(batch.map((m) => m.id)),
  });
  t.after(() => inbox.close());
  // The formatted sender header alone is too large: body-only sizing is unsafe.
  inbox.add({ ...msg('large'), fromName: '🙂'.repeat(100), text: 'x' });
  inbox.add(msg('first'));
  inbox.add({ ...msg('silent'), delivery: 'fyi' });
  inbox.add(msg('second'));
  await waitFor(() => batches.length === 1 && inbox.status().pushing === 0);
  assert.deepEqual(batches, [['first', 'second']]);
  assert.equal(inbox.status().oversized, 1);
  inbox.add(msg('third'));
  await waitFor(() => batches.length === 2 && inbox.status().pushing === 0);
  assert.deepEqual(batches, [['first', 'second'], ['third']]);
  const read = inbox.take();
  assert.deepEqual(read.messages.map((m) => m.id), ['large', 'silent']);
  assert.equal(read.oversized, 1);
  assert.equal(read.pushedSinceRead, 3);
  assert.equal(inbox.status().oversized, undefined);
});

test('a definite failed bounded batch does not hot-retry while later batches drain', async (t) => {
  const pushSize = (batch) => Buffer.byteLength(formatPush(batch));
  const attempts = [];
  const inbox = createInbox({ debounceMs: 1, pushSize, maxPushBytes: pushSize([msg('a')]),
    push: async (batch) => {
      attempts.push(batch.map((m) => m.text));
      if (batch.some((m) => m.text === 'a')) throw new Error('first message rejected');
    },
  });
  t.after(() => inbox.close());
  for (const text of ['a', 'b', 'c']) inbox.add(msg(text));
  await waitFor(() => attempts.length === 3 && inbox.status().pushing === 0);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(attempts, [['a'], ['b'], ['c']]);
  assert.equal(inbox.status().unread, 1);
  // A real new arrival permits one additional attempt, not an endless retry.
  inbox.add(msg('d'));
  await waitFor(() => attempts.length === 5 && inbox.status().pushing === 0);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(attempts, [['a'], ['b'], ['c'], ['a'], ['d']]);
  const read = inbox.take();
  assert.deepEqual(read.messages.map((m) => m.text), ['a']);
  assert.equal(read.pushedSinceRead, 3);
  assert.equal(read.unconfirmed, undefined);
});

test('uncertain bounded batches remain readable and never retry as other batches drain', async (t) => {
  const pushSize = (batch) => Buffer.byteLength(formatPush(batch));
  const attempts = [];
  const inbox = createInbox({ debounceMs: 1, pushSize, maxPushBytes: pushSize([msg('a')]),
    push: async (batch) => {
      attempts.push(batch.map((m) => m.text));
      if (batch.some((m) => m.text === 'a')) throw Object.assign(new Error('receipt lost'), { deliveryUncertain: true });
    },
  });
  t.after(() => inbox.close());
  for (const text of ['a', 'b', 'c']) inbox.add(msg(text));
  await waitFor(() => attempts.length === 3 && inbox.status().pushing === 0);
  inbox.add(msg('d'));
  await waitFor(() => attempts.length === 4 && inbox.status().pushing === 0);
  assert.deepEqual(attempts, [['a'], ['b'], ['c'], ['d']]);
  const read = inbox.take();
  assert.deepEqual(read.messages.map((m) => m.text), ['a']);
  assert.equal(read.unconfirmed, 1);
  assert.equal(read.pushedSinceRead, 3);
});

test('a failed size calculation preserves accepted messages without an unhandled timer failure', async (t) => {
  const pushes = [];
  const errors = [];
  const inbox = createInbox({ debounceMs: 1, maxPushBytes: 100,
    pushSize: () => { throw new Error('format unavailable'); },
    onPushError: (error) => errors.push(error), push: async (batch) => pushes.push(batch),
  });
  t.after(() => inbox.close());
  assert.equal(inbox.add(msg('accepted')), true);
  await waitFor(() => errors.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(pushes, []);
  assert.deepEqual(errors, ['format unavailable']);
  assert.deepEqual(inbox.take().messages.map((m) => m.text), ['accepted']);
});

test('observed held or uncertain delivery stays suppressed across restart and explicit reads report it', async (t) => {
  const file = inboxFile(t);
  const first = createInbox({ journalPath: file, debounceMs: 1, push: async () => {
    throw Object.assign(new Error('native receipt is held'), { deliveryUncertain: true });
  } });
  first.add({ ...msg('held'), delivery: 'urgent' });
  await waitFor(() => first.status().unconfirmed === 1 && first.status().pushing === 0);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.version, 2);
  assert.equal(saved.messages[0].pushUncertain, true);
  first.close();
  const pushes = [];
  const resumed = createInbox({ journalPath: file, debounceMs: 1, push: async (batch) => pushes.push(batch.map((m) => m.text)) });
  assert.equal(resumed.status().unconfirmed, 1);
  resumed.add(msg('fresh'));
  await waitFor(() => pushes.length === 1 && resumed.status().pushing === 0);
  assert.deepEqual(pushes, [['fresh']]);
  const read = resumed.take();
  assert.deepEqual(read.messages.map((m) => m.text), ['held']);
  assert.equal(read.unconfirmed, 1);
  assert.equal(read.messages[0].pushUncertain, undefined); // storage metadata never enters the prompt
  resumed.close();
  const final = createInbox({ journalPath: file, push: null });
  assert.equal(final.status().unconfirmed, 0);
  assert.deepEqual(final.take().messages, []);
  final.close();
});

test('a crash after observed uncertainty cannot restart the automatic push', async (t) => {
  const file = inboxFile(t);
  const module = new URL('../plugins/claude-bridge/server/inbox.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createInbox } from ${JSON.stringify(module)};
    const inbox = createInbox({ journalPath: ${JSON.stringify(file)}, debounceMs: 1,
      push: async () => { throw Object.assign(new Error('host acknowledgement lost'), { deliveryUncertain: true }); },
      onPushError: () => process.kill(process.pid, 'SIGKILL') });
    inbox.add(${JSON.stringify(msg('observed-before-crash'))});
    setInterval(() => {}, 1000);
  `], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const pushes = [];
  const recovered = createInbox({ journalPath: file, debounceMs: 1, push: async (batch) => pushes.push(batch) });
  t.after(() => recovered.close());
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(pushes, []);
  assert.equal(recovered.take().unconfirmed, 1);
});

test('a full snapshot reserves space for durable no-retry state before host delivery', async (t) => {
  const file = inboxFile(t);
  const seed = createInbox({ journalPath: file, push: null });
  seed.add(msg('exact-size-bound'));
  seed.close();
  const bytes = fs.statSync(file).size;
  const inbox = createInbox({ journalPath: file, maxBytes: bytes, debounceMs: 1, push: async () => {
    throw Object.assign(new Error('held'), { deliveryUncertain: true });
  } });
  t.after(() => inbox.close());
  await waitFor(() => inbox.status().unconfirmed === 1 && inbox.status().pushing === 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).messages[0].pushUncertain, true);
  assert.ok(fs.statSync(file).size <= bytes);
  assert.doesNotMatch(inbox.status().lastPushError, /could not persist/);
});

test('legacy snapshots migrate before pushing and malformed no-retry state is refused', (t) => {
  const file = inboxFile(t);
  const seed = createInbox({ journalPath: file, push: null });
  seed.add(msg('legacy'));
  seed.close();
  const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
  legacy.version = 1;
  delete legacy.messages[0].pushUncertain;
  fs.writeFileSync(file, JSON.stringify(legacy), { mode: 0o600 });
  const migrated = createInbox({ journalPath: file, push: null });
  assert.equal(migrated.status().unread, 1);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.version, 2);
  assert.equal(saved.messages[0].pushUncertain, false);
  migrated.close();
  for (const invalid of [undefined, 'true', 1, null]) {
    const malformed = structuredClone(saved);
    if (invalid === undefined) delete malformed.messages[0].pushUncertain;
    else malformed.messages[0].pushUncertain = invalid;
    fs.writeFileSync(file, JSON.stringify(malformed));
    assert.throws(() => createInbox({ journalPath: file }), /no-retry state/);
  }
});

test('failed no-retry persistence is reported and clean shutdown retries only the disk commit', async (t) => {
  const file = inboxFile(t);
  let reject;
  let attempts = 0;
  const inbox = createInbox({ journalPath: file, debounceMs: 1, push: () => {
    attempts++;
    return new Promise((_resolve, fail) => { reject = fail; });
  } });
  inbox.add(msg('disk-repair'));
  await waitFor(() => reject);
  fs.chmodSync(file, 0o644);
  reject(Object.assign(new Error('held'), { deliveryUncertain: true }));
  await waitFor(() => inbox.status().lastPushError?.includes('could not persist no-retry state'));
  assert.match(inbox.status().lastPushError, /restart may replay/);
  assert.equal(inbox.status().unconfirmed, 1);
  fs.chmodSync(file, 0o600);
  inbox.close();
  assert.equal(attempts, 1);
  const recovered = createInbox({ journalPath: file, push: null });
  assert.equal(recovered.take().unconfirmed, 1);
  recovered.close();
});

test('failed completion after host acceptance durably suppresses the recovered message when storage recovers', async (t) => {
  const file = inboxFile(t);
  const originalRename = fs.renameSync;
  let failNext = false;
  const mock = t.mock.method(fs, 'renameSync', (...args) => {
    if (failNext) { failNext = false; throw new Error('one failed completion commit'); }
    return originalRename(...args);
  });
  const inbox = createInbox({ journalPath: file, debounceMs: 1, push: async () => { failNext = true; } });
  inbox.add(msg('already-host-accepted'));
  await waitFor(() => inbox.status().unconfirmed === 1 && inbox.status().pushing === 0);
  inbox.close();
  mock.mock.restore();
  const recovered = createInbox({ journalPath: file, push: null });
  const read = recovered.take();
  assert.equal(read.unconfirmed, 1);
  assert.equal(read.messages[0].text, 'already-host-accepted');
  recovered.close();
});

test('space notifications run only after a durable read frees messages', (t) => {
  const file = inboxFile(t);
  let notifications = 0;
  const inbox = createInbox({ journalPath: file, push: null, onSpaceAvailable: () => {
    notifications++;
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).messages.length, 0);
  } });
  t.after(() => inbox.close());
  inbox.take();
  assert.equal(notifications, 0);
  inbox.add(msg('read-to-free-space'));
  fs.chmodSync(file, 0o644);
  assert.throws(() => inbox.take(), /private regular file/);
  assert.equal(notifications, 0);
  fs.chmodSync(file, 0o600);
  assert.equal(inbox.take().messages.length, 1);
  assert.equal(notifications, 1);
  inbox.take();
  assert.equal(notifications, 1);
});

test('notification errors cannot undo committed reads or native host pushes', async (t) => {
  const errors = [];
  const manual = createInbox({ onSpaceAvailable: () => { throw new Error('manual notification failed'); }, onPushError: err => errors.push(err) });
  manual.add(msg('manual'));
  assert.equal(manual.take().messages[0].text, 'manual');
  assert.equal(manual.status().unread, 0);
  assert.match(errors[0], /Queue space notification failed: manual notification failed/);
  manual.close();
  let pushes = 0;
  const file = inboxFile(t);
  const automatic = createInbox({ journalPath: file, debounceMs: 1,
    push: async () => { pushes++; },
    onSpaceAvailable: async () => { throw new Error('async notification failed'); },
    onPushError: err => errors.push(err),
  });
  t.after(() => automatic.close());
  automatic.add(msg('automatic'));
  await waitFor(() => errors.length === 2);
  assert.equal(pushes, 1);
  assert.equal(automatic.status().unread, 0);
  assert.equal(automatic.status().unconfirmed, 0);
  assert.equal(automatic.take().pushedSinceRead, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).messages.length, 0);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(pushes, 1);
});

test('a rejected host push does not announce free queue space', async (t) => {
  let notifications = 0;
  const inbox = createInbox({ debounceMs: 1,
    push: async () => { throw new Error('host unavailable'); },
    onSpaceAvailable: () => { notifications++; },
  });
  t.after(() => inbox.close());
  inbox.add(msg('still-full'));
  await waitFor(() => inbox.status().lastPushError);
  assert.equal(notifications, 0);
  assert.equal(inbox.status().unread, 1);
});

test('native hook reads consume one bounded normal or urgent batch while FYI and oversized messages remain silent', (t) => {
  const file = inboxFile(t);
  const pushSize = messages => Buffer.byteLength(formatPush(messages));
  let spaces = 0;
  const inbox = createInbox({ journalPath: file, push: null, pushSize, maxPushBytes: pushSize([msg('one')]),
    onSpaceAvailable: () => { spaces++; },
  });
  t.after(() => inbox.close());
  // Put skipped entries first to show that they cannot block eligible messages.
  inbox.add({ ...msg('silent'), delivery: 'fyi' });
  inbox.add({ ...msg('large'), text: 'x'.repeat(1000) });
  inbox.add(msg('one'));
  inbox.add(msg('two'));
  const first = inbox.take({ autoOnly: true });
  assert.deepEqual(first.messages.map(message => message.id), ['one']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).messages.length, 3);
  assert.deepEqual(inbox.take({ autoOnly: true }).messages.map(message => message.id), ['two']);
  assert.deepEqual(inbox.take({ autoOnly: true }).messages, []);
  assert.equal(spaces, 2);
  const explicit = inbox.take();
  assert.deepEqual(explicit.messages.map(message => message.id), ['silent', 'large']);
  assert.equal(explicit.oversized, 1);
  const urgentMessage = { ...msg('urgent'), delivery: 'urgent' };
  const urgent = createInbox({ push: null, pushSize, maxPushBytes: pushSize([urgentMessage]) });
  urgent.add(urgentMessage);
  assert.equal(urgent.take({ autoOnly: true }).messages[0].delivery, 'urgent');
  urgent.close();
});

test('native hook reads preserve uncertain messages, delivery notices and successful push counters', async (t) => {
  const inbox = createInbox({ debounceMs: 1, push: async batch => {
    if (batch.some(message => message.id === 'held')) throw Object.assign(new Error('held for approval'), { deliveryUncertain: true });
  } });
  t.after(() => inbox.close());
  inbox.add(msg('held'));
  await waitFor(() => inbox.status().unconfirmed === 1 && inbox.status().pushing === 0);
  inbox.add(msg('pushed'));
  await waitFor(() => inbox.status().unread === 1 && inbox.status().pushing === 0);
  inbox.notice('native receipt update');
  inbox.add({ ...msg('fyi'), delivery: 'fyi' });
  inbox.add(msg('hook-eligible'));
  const automatic = inbox.take({ autoOnly: true });
  assert.deepEqual(automatic.messages.map(message => message.id), ['hook-eligible']);
  assert.deepEqual(automatic.notices, []);
  assert.equal(automatic.pushedSinceRead, 0);
  assert.equal(inbox.status().unconfirmed, 1);
  assert.equal(inbox.status().notices, 1);
  const explicit = inbox.take();
  assert.deepEqual(explicit.messages.map(message => message.id), ['held', 'fyi']);
  assert.equal(explicit.unconfirmed, 1);
  assert.deepEqual(explicit.notices, ['native receipt update']);
  assert.equal(explicit.pushedSinceRead, 1);
});

test('native hook reads never consume a message reserved by an active native push', async (t) => {
  let release;
  const inbox = createInbox({ debounceMs: 1, push: () => new Promise(resolve => { release = resolve; }) });
  t.after(() => inbox.close());
  inbox.add(msg('in-flight'));
  await waitFor(() => release);
  inbox.add(msg('hook-only'));
  assert.deepEqual(inbox.take({ autoOnly: true }).messages.map(message => message.id), ['hook-only']);
  assert.deepEqual(inbox.take({ autoOnly: true }).messages, []);
  assert.equal(inbox.status().pushing, 1);
  release();
  await waitFor(() => inbox.status().pushing === 0);
  const read = inbox.take();
  assert.deepEqual(read.messages, []);
  assert.equal(read.pushedSinceRead, 1);
});
