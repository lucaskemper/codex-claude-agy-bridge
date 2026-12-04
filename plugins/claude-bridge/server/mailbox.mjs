/**
 * Stable session addresses and durable offline delivery, on one user's local disk.
 * A mailbox has short transactions, independent of the receiver's lifetime inbox
 * lock. Acceptance into the receiver's durable inbox precedes dequeueing here.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { openInboxStore } from './inbox-store.mjs';
import { deliveryMode } from './message.mjs';

const HOSTS = ['claude', 'codex', 'agy'];
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ADDRESS = new RegExp(`^bridge:(claude|codex|agy):(${UUID})$`, 'i');
const FILENAME = new RegExp(`^(claude|codex|agy)-(${UUID})\\.json$`);
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const MAX_MESSAGES = 10_000;
const MAX_BYTES = 16 * 1024 * 1024;
const now = () => Date.now();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve));

export function parseMailboxAddress(value) {
  if (typeof value !== 'string') return undefined;
  const match = ADDRESS.exec(value);
  if (!match) return undefined;
  const host = match[1].toLowerCase();
  const sessionId = match[2].toLowerCase();
  return { host, sessionId, address: `bridge:${host}:${sessionId}` };
}

function identity(address) {
  const value = parseMailboxAddress(address);
  if (!value) throw new Error('Invalid mailbox address: expected bridge:<claude|codex|agy>:<full UUID>.');
  return value;
}

function privateDirectory(dir, create) {
  if (!path.isAbsolute(dir)) throw new Error('Mailbox state directory must be absolute.');
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077)) {
    throw new Error(`Mailbox directory must be owned and private (0700): ${dir}`);
  }
}

function directory(env, create = true) {
  const root = env.CLAUDE_BRIDGE_STATE_DIR || path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'bridge-inbox');
  privateDirectory(root, create);
  const dir = path.join(root, 'mailboxes');
  privateDirectory(dir, create);
  return dir;
}

function limits(options) {
  const maxMessages = options.maxMessages ?? MAX_MESSAGES;
  const maxReceipts = options.maxReceipts ?? MAX_MESSAGES;
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  const lockTimeoutMs = options.lockTimeoutMs ?? 3000;
  if (![maxMessages, maxReceipts, maxBytes, lockTimeoutMs].every((x) => Number.isSafeInteger(x) && x > 0) || maxReceipts < maxMessages) {
    throw new Error('Mailbox limits must be positive integers and receipts must cover pending messages.');
  }
  return { maxMessages, maxReceipts, maxBytes, lockTimeoutMs };
}

const keyOf = (message) => JSON.stringify([message.from, message.id]);
const fingerprint = (message) => createHash('sha256').update(JSON.stringify([
  message.text, message.delivery ?? 'normal', message.fromName ?? null, message.senderKind ?? null,
])).digest('hex');

function copyMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) ||
      typeof message.id !== 'string' || !message.id || message.id.length > 256 || /[\x00-\x1f\x7f]/.test(message.id) ||
      typeof message.from !== 'string' || !message.from || message.from.length > 4096 || /[\x00-\x1f\x7f]/.test(message.from) ||
      typeof message.text !== 'string' || !message.text.trim() || message.text.includes('\0') ||
      (message.fromName !== undefined && (typeof message.fromName !== 'string' || message.fromName.length > 256)) ||
      (message.senderKind !== undefined && !HOSTS.includes(message.senderKind)) ||
      !Number.isSafeInteger(message.ts) || message.ts < 0 || message.ts > 8_640_000_000_000_000) {
    throw new Error('Invalid mailbox message.');
  }
  const delivery = deliveryMode(message.delivery);
  return {
    id: message.id, from: message.from, text: message.text, ts: message.ts,
    ...(message.fromName !== undefined && { fromName: message.fromName }),
    ...(message.senderKind !== undefined && { senderKind: message.senderKind }),
    ...(delivery !== 'normal' && { delivery }),
  };
}

function validName(name) {
  return typeof name === 'string' && name.trim().length > 0 && name.length <= 256 && !/[\0\r\n]/.test(name);
}

function validCwd(cwd) {
  return cwd === undefined || (typeof cwd === 'string' && path.isAbsolute(cwd) && cwd.length <= 4096 && !cwd.includes('\0'));
}

function decode(json, target, bound) {
  let value;
  try { value = JSON.parse(json); } catch { throw new Error(`Corrupt mailbox snapshot: ${target.address}`); }
  const session = value?.session;
  if (value?.version !== 1 || !session || session.host !== target.host || session.sessionId !== target.sessionId ||
      !validName(session.name) || !validCwd(session.cwd) ||
      !Number.isSafeInteger(session.createdAt) || session.createdAt < 0 ||
      !Number.isSafeInteger(session.updatedAt) || session.updatedAt < session.createdAt ||
      !Array.isArray(value.messages) || value.messages.length > bound.maxMessages ||
      !Array.isArray(value.receipts) || value.receipts.length > bound.maxReceipts) {
    throw new Error(`Invalid mailbox snapshot: ${target.address}`);
  }
  const receipts = new Map();
  for (const entry of value.receipts) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || entry[0].length > 9000 ||
        typeof entry[1] !== 'string' || !/^[0-9a-f]{64}$/.test(entry[1]) || receipts.has(entry[0])) {
      throw new Error(`Invalid mailbox receipts: ${target.address}`);
    }
    receipts.set(...entry);
  }
  const messages = value.messages.map(copyMessage);
  const keys = new Set();
  for (const message of messages) {
    const key = keyOf(message);
    if (keys.has(key) || receipts.get(key) !== fingerprint(message)) throw new Error(`Invalid mailbox message receipt: ${target.address}`);
    keys.add(key);
  }
  return { version: 1, session: {
    host: session.host, sessionId: session.sessionId, name: session.name,
    ...(session.cwd !== undefined && { cwd: session.cwd }), createdAt: session.createdAt, updatedAt: session.updatedAt,
  }, messages, receipts: [...receipts] };
}

const describe = (state) => ({ ...state.session, address: `bridge:${state.session.host}:${state.session.sessionId}`, unread: state.messages.length });

async function transaction(address, options, operation, { create = false } = {}) {
  const target = identity(address);
  const env = options.env ?? process.env;
  const bound = limits(options);
  const file = path.join(directory(env), `${target.host}-${target.sessionId}.json`);
  const deadline = now() + bound.lockTimeoutMs;
  let store;
  for (;;) {
    try {
      store = openInboxStore(file, { maxBytes: bound.maxBytes });
      break;
    } catch (err) {
      if (err.code !== 'LOCAL_OWNER_ACTIVE') throw err;
      if (now() >= deadline) throw new Error(`Mailbox is busy; nothing accepted by this attempt: ${target.address}`, { cause: err });
      // Only lock contention is retried. Host delivery and writes are never replayed here.
      await sleep(10 + Math.floor(Math.random() * 25));
    }
  }
  try {
    const state = store.initial === undefined ? undefined : decode(store.initial, target, bound);
    if (!state && !create) throw new Error(`Unknown mailbox ${target.address}; the exact session must register first.`);
    return operation(state, store, target, bound);
  } finally {
    store.close();
  }
}

/** Register only an exact, natively established session identity; no PID/cwd guessing. */
export async function createMailboxSession({ host, sessionId, name, cwd, ...options }) {
  const target = identity(`bridge:${host}:${sessionId}`);
  if (name !== undefined && !validName(name)) throw new Error('Mailbox name must be a nonempty, single-line string of at most 256 characters.');
  if (!validCwd(cwd)) throw new Error('Mailbox cwd must be an absolute path.');
  return transaction(target.address, options, (previous, store) => {
    const nameValue = name ?? previous?.session.name ?? `${target.host}-${target.sessionId.slice(0, 8)}`;
    const cwdValue = cwd ?? previous?.session.cwd;
    if (previous && previous.session.name === nameValue && previous.session.cwd === cwdValue) return describe(previous);
    const timestamp = now();
    const state = previous ?? { version: 1, messages: [], receipts: [] };
    state.session = {
      host: target.host, sessionId: target.sessionId, name: nameValue,
      ...(cwdValue !== undefined && { cwd: cwdValue }),
      createdAt: previous?.session.createdAt ?? timestamp, updatedAt: Math.max(previous?.session.createdAt ?? 0, timestamp),
    };
    store.save(state);
    return describe(state);
  }, { create: true });
}

function checkedRead(file, maxBytes) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    // Another transaction can atomically replace the snapshot after open(). The
    // opened, now-unlinked inode is still a complete valid snapshot; hardlinks
    // remain forbidden. All permission/type checks apply to this descriptor.
    if (!stat.isFile() || stat.nlink > 1 || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077)) {
      throw new Error(`Mailbox file must be an owned private regular file (0600): ${file}`);
    }
    if (stat.size > maxBytes) throw new Error(`Mailbox exceeds its ${maxBytes}-byte limit: ${file}`);
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}

/** Includes registered closed sessions; presence and native agent state are separate. */
export async function listMailboxSessions(options = {}) {
  const bound = limits(options);
  let dir;
  try { dir = directory(options.env ?? process.env, false); } catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  const results = [];
  for (const file of fs.readdirSync(dir).sort()) {
    const match = FILENAME.exec(file);
    if (!match) continue;
    const target = identity(`bridge:${match[1]}:${match[2]}`);
    results.push(describe(decode(checkedRead(path.join(dir, file), bound.maxBytes), target, bound)));
  }
  return results;
}

/** Success means fsynced local queue acceptance, never native-host/read confirmation. */
export async function enqueueMailbox(address, message, options = {}) {
  const accepted = copyMessage({ ...message, ts: message?.ts ?? now() });
  return transaction(address, options, (state, store, target, bound) => {
    const key = keyOf(accepted);
    const hash = fingerprint(accepted);
    const receipts = new Map(state.receipts);
    if (receipts.has(key)) {
      if (receipts.get(key) !== hash) throw new Error('Mailbox message ID was already used with different content or provenance.');
      return { accepted: false, duplicate: true, address: target.address, unread: state.messages.length };
    }
    if (state.messages.length >= bound.maxMessages) throw new Error(`Mailbox is full (${bound.maxMessages} messages); nothing accepted.`);
    state.messages.push(accepted);
    receipts.set(key, hash);
    if (receipts.size > bound.maxReceipts) {
      const pendingKeys = new Set(state.messages.map(keyOf));
      for (const old of receipts.keys()) {
        if (!pendingKeys.has(old)) receipts.delete(old);
        if (receipts.size <= bound.maxReceipts) break;
      }
    }
    state.receipts = [...receipts];
    store.save(state);
    return { accepted: true, duplicate: false, address: target.address, unread: state.messages.length };
  });
}

/**
 * The callback MUST synchronously persist acceptance (e.g. inbox.add). A crash
 * between that commit and this dequeue replays the same sender+ID; inbox dedup
 * prevents a second delivery. Never use an asynchronous native push directly.
 */
export async function drainMailbox(address, acceptMessage, options = {}) {
  if (typeof acceptMessage !== 'function') throw new Error('Mailbox drain requires a synchronous durable accept callback.');
  const batchSize = options.batchSize ?? 128;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_MESSAGES) throw new Error('Invalid mailbox drain batch size.');
  return transaction(address, options, (state, store) => {
    let drained = 0;
    let failure;
    for (const message of state.messages.slice(0, batchSize)) {
      try {
        const result = acceptMessage({ ...message });
        if (typeof result?.then === 'function') {
          Promise.resolve(result).catch(() => {});
          throw new Error('Mailbox acceptance must complete synchronously and durably.');
        }
        drained++;
      } catch (err) { failure = err; break; }
    }
    if (drained) {
      state.messages.splice(0, drained);
      store.save(state);
    }
    if (failure) throw failure;
    return { drained, remaining: state.messages.length };
  });
}

/** Watch the directory (atomic replacement changes inodes), then drain once. */
export function watchMailbox(address, acceptMessage, options = {}) {
  const target = identity(address);
  const dir = directory(options.env ?? process.env);
  const filename = `${target.host}-${target.sessionId}.json`;
  let closed = false;
  let requested = false;
  let running;
  const onError = (err) => { try { options.onError?.(err); } catch { /* diagnostics cannot consume messages */ } };
  const drain = () => {
    if (closed) return Promise.resolve({ drained: 0, remaining: 0 });
    requested = true;
    if (running) return running;
    running = (async () => {
      let total = 0;
      let remaining = 0;
      do {
        requested = false;
        if (closed) break;
        const result = await drainMailbox(target.address, (message) => {
          if (closed) throw new Error('Mailbox watcher is closed.');
          return acceptMessage(message);
        }, options);
        total += result.drained;
        remaining = result.remaining;
        if (remaining) requested = true;
        if (requested) await yieldEventLoop();
      } while (requested && !closed);
      return { drained: total, remaining };
    })().finally(() => {
      running = undefined;
      // An inbox can free capacity while this drain's rejection is settling.
      // Preserve that explicit wakeup instead of losing it with the failed run.
      // A still-full retry makes no write and requests no further run itself.
      if (requested && !closed) queueMicrotask(() => {
        if (requested && !closed) void drain().catch(onError);
      });
    });
    return running;
  };
  const watcher = fs.watch(dir, (_event, name) => {
    if (!closed && (name === null || String(name) === filename)) void drain().catch(onError);
  });
  watcher.on('error', onError);
  const ready = drain();
  // Expose initialization failure to callers, without an unhandled background rejection.
  ready.catch(onError);
  return { ready, drain, close() { if (closed) return; closed = true; watcher.close(); } };
}
