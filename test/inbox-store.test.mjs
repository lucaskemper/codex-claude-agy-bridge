import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { acquireLocalOwnership, openInboxStore } from '../plugins/claude-bridge/server/inbox-store.mjs';
import { createMailboxSession, listMailboxSessions } from '../plugins/claude-bridge/server/mailbox.mjs';
import { tempDir } from './helpers.mjs';

test('a lock released between open and fstat is absent, not an unsafe live owner', (t) => {
  const file = path.join(tempDir(t), 'inbox.json');
  const releaseFirst = acquireLocalOwnership(file);
  t.after(releaseFirst);
  const firstLock = path.join(`${file}.locks`, fs.readdirSync(`${file}.locks`)[0]);
  const originalOpen = fs.openSync;
  let released = false;
  t.mock.method(fs, 'openSync', (target, ...args) => {
    const fd = originalOpen(target, ...args);
    if (target === firstLock && !released) {
      released = true;
      releaseFirst();
      assert.equal(fs.fstatSync(fd).nlink, 0);
    }
    return fd;
  });
  const releaseSecond = acquireLocalOwnership(file);
  t.after(releaseSecond);
  assert.equal(released, true);
  assert.equal(fs.readdirSync(`${file}.locks`).length, 1);
  releaseSecond();
  assert.deepEqual(fs.readdirSync(`${file}.locks`), []);
});

test('mailbox discovery can read an immutable snapshot replaced between open and fstat', async (t) => {
  const root = tempDir(t);
  const env = { CLAUDE_BRIDGE_STATE_DIR: path.join(root, 'state') };
  const id = '12121212-3434-5656-7878-909090909090';
  await createMailboxSession({ host: 'codex', sessionId: id, name: 'before', env });
  const file = path.join(env.CLAUDE_BRIDGE_STATE_DIR, 'mailboxes', `codex-${id}.json`);
  const changed = JSON.parse(fs.readFileSync(file, 'utf8'));
  changed.session.name = 'after';
  const replacement = `${file}.replacement`;
  fs.writeFileSync(replacement, JSON.stringify(changed), { mode: 0o600 });
  const originalOpen = fs.openSync;
  let replaced = false;
  t.mock.method(fs, 'openSync', (target, ...args) => {
    const fd = originalOpen(target, ...args);
    if (target === file && !replaced) {
      replaced = true;
      fs.renameSync(replacement, file);
      assert.equal(fs.fstatSync(fd).nlink, 0);
    }
    return fd;
  });
  assert.equal((await listMailboxSessions({ env }))[0].name, 'before');
  assert.equal((await listMailboxSessions({ env }))[0].name, 'after');
});

test('regular inbox snapshots continue to reject linked files', (t) => {
  const root = tempDir(t);
  const file = path.join(root, 'inbox.json');
  fs.writeFileSync(file, '{}', { mode: 0o600 });
  fs.linkSync(file, path.join(root, 'alias.json'));
  assert.throws(() => openInboxStore(file, { maxBytes: 1000 }), /private regular file/);
});
