/**
 * Persist accepted messages before acknowledging them and remove them only after a
 * successful host queue or inbox read. A crash after host acceptance but before the
 * durable completion can redeliver a message; this is not an exactly-once protocol.
 * Once an ambiguous/held outcome is observed, its no-retry state is durable too.
 */
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { openInboxStore } from './inbox-store.mjs';
import { deliveryMode } from './message.mjs';

const PUSH_DEBOUNCE_MS = 500;
const DEFAULT_MAX_MESSAGES = 10_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const MAX_NOTICES = 1000;
const MAX_NOTICE_BYTES = 64 * 1024;

const messageKey = (message) => JSON.stringify([message.from, message.id]);
// Keep normal hashes compatible with existing snapshots. Mode changes for a
// retransmitted ID are conflicts, not another opportunity to wake a session.
const fingerprint = (message) => {
  const hash = createHash('sha256').update(message.text).digest('hex');
  return message.delivery && message.delivery !== 'normal' ? message.delivery + ':' + hash : hash;
};

function copyMessage(message) {
  if (!message || typeof message !== 'object' || typeof message.from !== 'string' ||
      typeof message.text !== 'string' || typeof message.id !== 'string' || !message.id ||
      message.id.length > 256 || message.from.length > 4096 || !Number.isSafeInteger(message.ts) ||
      message.ts < 0 || message.ts > 8_640_000_000_000_000 ||
      (message.fromName !== undefined && typeof message.fromName !== 'string')) {
    throw new Error('Invalid inbox message');
  }
  const delivery = deliveryMode(message.delivery);
  if (message.senderKind !== undefined && !['claude', 'codex', 'agy'].includes(message.senderKind)) throw new Error('Invalid sender kind');
  return { id: message.id, from: message.from, ...(message.fromName !== undefined && { fromName: message.fromName }), text: message.text, ts: message.ts,
    ...(delivery !== 'normal' && { delivery }), ...(message.senderKind && { senderKind: message.senderKind }) };
}

/**
 * push(messages) resolves only after the host accepted them. Rejection leaves them
 * unread. enablePersistence(path) must run before accepting a message; the path is
 * immutable and exclusively locked until close(). Recovered messages use the same
 * debounce as new arrivals. maxReceipts bounds persisted duplicate suppression.
 * pushSize(messages) measures the complete host payload, including formatting, in
 * bytes. With maxPushBytes, oversized single messages stay available for a manual
 * read while eligible messages drain in bounded, ordered batches.
 * onSpaceAvailable() runs after a durable read/push frees entries, so an upstream
 * mailbox can retry its blocked drain without a new message or a polling loop.
 */
export function createInbox({ push, debounceMs = PUSH_DEBOUNCE_MS, onPushError, journalPath,
  maxMessages = DEFAULT_MAX_MESSAGES, maxBytes = DEFAULT_MAX_BYTES, maxReceipts = DEFAULT_MAX_MESSAGES,
  pushSize, maxPushBytes = Infinity, onSpaceAvailable } = {}) {
  if (![maxMessages, maxBytes, maxReceipts].every((n) => Number.isSafeInteger(n) && n > 0) || maxReceipts < maxMessages) {
    throw new Error('Inbox limits must be positive integers; maxReceipts must cover maxMessages');
  }
  if ((maxPushBytes !== Infinity && (!Number.isSafeInteger(maxPushBytes) || maxPushBytes <= 0)) ||
      (pushSize !== undefined && typeof pushSize !== 'function') ||
      (maxPushBytes !== Infinity && !pushSize)) {
    throw new Error('maxPushBytes must be a positive integer and requires a pushSize function');
  }
  if (onSpaceAvailable !== undefined && typeof onSpaceAvailable !== 'function') throw new Error('onSpaceAvailable must be a function');
  let pending = [];
  let receipts = new Map();
  const notices = [];
  let noticeBytes = 0;
  let noticeOverflow = 0;
  const waiters = new Set();
  let timer;
  let timerUrgent = false;
  let activeBatch;
  const uncertain = new Set();
  const oversized = new Set();
  const failedAt = new Map();
  let arrivalGeneration = 0;
  let pushedSinceRead = 0;
  let lastPushError;
  let store;
  let storagePath;
  let uncertaintyDirty = false;
  let closed = false;
  let used = false;

  const ensureOpen = () => { if (closed) throw new Error('Inbox is closed'); };
  const wake = () => {
    for (const resolve of waiters) resolve();
    waiters.clear();
  };
  const snapshot = (messages = pending, seen = receipts) => ({
    version: 2,
    // Reserving a false flag on acceptance ensures marking a message uncertain
    // cannot overflow an otherwise full snapshot: JSON true is shorter than false.
    messages: messages.map((message) => ({ ...message, pushUncertain: uncertain.has(messageKey(message)) })),
    receipts: [...seen],
  });
  const persist = (messages, seen) => {
    const state = snapshot(messages, seen);
    if (Buffer.byteLength(JSON.stringify(state) + '\n') > maxBytes) throw new Error(`Inbox exceeds its ${maxBytes}-byte limit`);
    store?.save(state);
    uncertaintyDirty = false;
  };
  const available = () => activeBatch ? pending.filter((m) => !activeBatch.has(messageKey(m))) : pending;
  const pushable = () => pending.filter((m) => {
    const key = messageKey(m);
    return m.delivery !== 'fyi' && !uncertain.has(key) && !oversized.has(key) && failedAt.get(key) !== arrivalGeneration;
  });
  const nextBatch = (candidates = pushable()) => {
    if (maxPushBytes === Infinity) return candidates;
    const size = (messages) => {
      const bytes = pushSize(messages);
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('pushSize must return a nonnegative byte count');
      return bytes;
    };
    let batch = [];
    for (const message of candidates) {
      if (size([message]) > maxPushBytes) {
        oversized.add(messageKey(message));
        continue;
      }
      const next = [...batch, message];
      if (size(next) > maxPushBytes) break;
      batch = next;
    }
    return batch;
  };
  const schedule = () => {
    if (closed || !push || activeBatch || waiters.size) return;
    const batch = pushable();
    if (!batch.length) return;
    const urgent = batch.some((m) => m.delivery === 'urgent');
    if (timer) {
      if (!urgent || timerUrgent) return;
      clearTimeout(timer);
    }
    timerUrgent = urgent;
    timer = setTimeout(flush, urgent ? 0 : debounceMs);
  };
  const reportPushError = (err) => {
    lastPushError = err?.message ?? String(err);
    try { onPushError?.(lastPushError); } catch { /* diagnostics must not lose a message */ }
  };
  const notifySpaceAvailable = () => {
    if (!onSpaceAvailable || closed) return;
    const failed = (err) => reportPushError(new Error(`Queue space notification failed: ${err?.message ?? err}`));
    try {
      const result = onSpaceAvailable();
      if (typeof result?.then === 'function') Promise.resolve(result).catch(failed);
    } catch (err) { failed(err); }
  };

  async function flush() {
    timer = undefined;
    timerUrgent = false;
    if (closed || !push || activeBatch || waiters.size) return;
    let batch;
    try {
      batch = nextBatch().map((m) => ({ ...m }));
    } catch (err) {
      // A formatting failure must not reject an already-durable acceptance or
      // escape a timer as an unhandled rejection. A new arrival may retry it.
      for (const message of pushable()) failedAt.set(messageKey(message), arrivalGeneration);
      reportPushError(err);
      wake();
      return;
    }
    if (!batch.length) return;
    const batchKeys = new Set(batch.map(messageKey));
    const attemptedGeneration = arrivalGeneration;
    activeBatch = batchKeys;
    let hostAccepted = false;
    let freedSpace = false;
    try {
      await push(batch);
      hostAccepted = true;
      if (closed) return; // pending stays durable when shutdown interrupted delivery
      const remaining = pending.filter((m) => !batchKeys.has(messageKey(m)));
      persist(remaining, receipts);
      pending = remaining;
      for (const key of batchKeys) failedAt.delete(key);
      pushedSinceRead += batch.length;
      lastPushError = undefined;
      freedSpace = true;
    } catch (err) {
      if (!closed) {
        for (const key of batchKeys) failedAt.set(key, attemptedGeneration);
        if (hostAccepted || err?.deliveryUncertain) {
          for (const key of batchKeys) uncertain.add(key);
          uncertaintyDirty = true;
          try {
            persist(pending, receipts);
          } catch (storageError) {
            // A broken disk cannot be made durable by the bridge. Preserve the
            // in-memory suppression, retry only saving it on the next commit or
            // close, and explicitly report the remaining restart ambiguity.
            reportPushError(new Error(`${err?.message ?? err}; could not persist no-retry state: ${storageError.message}; restart may replay these messages`));
            return;
          }
        }
        reportPushError(err);
      }
    } finally {
      activeBatch = undefined;
      wake();
      // This notification cannot turn a committed delivery into a failed push.
      if (freedSpace) notifySpaceAvailable();
      // Later batches can drain after a failure. Definite failures retry only
      // after a new normal/urgent arrival, never merely because a bounded batch
      // left more pending work. Observed uncertain delivery never auto-retries,
      // including after restart when its no-retry state was successfully saved.
      schedule();
    }
  }

  const inbox = {
    enablePersistence(file) {
      ensureOpen();
      if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Inbox path must be absolute');
      file = path.normalize(file);
      if (storagePath) {
        if (storagePath !== file) throw new Error('Cannot rebind a durable inbox to another session');
        return;
      }
      if (used || pending.length || activeBatch) throw new Error('Enable inbox persistence before accepting messages');
      const candidate = openInboxStore(file, { maxBytes });
      try {
        if (candidate.initial !== undefined) {
          let state;
          try { state = JSON.parse(candidate.initial); } catch { throw new Error(`Corrupt inbox snapshot: ${file}`); }
          if (!state || ![1, 2].includes(state.version) || !Array.isArray(state.messages) || !Array.isArray(state.receipts) ||
              state.messages.length > maxMessages || state.receipts.length > maxReceipts) {
            throw new Error(`Invalid inbox snapshot: ${file}`);
          }
          const recovered = state.messages.map(copyMessage);
          const recoveredReceipts = new Map();
          for (const entry of state.receipts) {
            if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' ||
                typeof entry[1] !== 'string' || !/^(?:(?:urgent|fyi):)?[0-9a-f]{64}$/.test(entry[1]) || recoveredReceipts.has(entry[0])) {
              throw new Error(`Invalid inbox receipts: ${file}`);
            }
            recoveredReceipts.set(...entry);
          }
          const keys = new Set();
          for (const message of recovered) {
            const key = messageKey(message);
            if (keys.has(key) || recoveredReceipts.get(key) !== fingerprint(message)) throw new Error(`Invalid inbox message receipts: ${file}`);
            keys.add(key);
          }
          const recoveredUncertain = new Set();
          for (const message of state.messages) {
            if (state.version === 2 && typeof message.pushUncertain !== 'boolean') throw new Error(`Invalid inbox no-retry state: ${file}`);
            if (state.version === 1 && message.pushUncertain !== undefined) throw new Error(`Invalid legacy inbox no-retry state: ${file}`);
            if (message.pushUncertain === true) recoveredUncertain.add(messageKey(message));
          }
          pending = recovered;
          receipts = recoveredReceipts;
          for (const key of recoveredUncertain) uncertain.add(key);
          // Reserve the v2 fields before attempting delivery of legacy state.
          // Refuse an over-limit migration instead of silently dropping metadata.
          if (state.version === 1) candidate.save(snapshot());
        } else {
          candidate.save(snapshot());
        }
        store = candidate;
        storagePath = file;
      } catch (err) {
        candidate.close();
        throw err;
      }
      schedule();
    },

    add(message) {
      ensureOpen();
      used = true;
      const accepted = copyMessage({ ...message, id: message?.id ?? randomUUID(), ts: message?.ts ?? Date.now() });
      const key = messageKey(accepted);
      const hash = fingerprint(accepted);
      if (receipts.has(key)) {
        if (receipts.get(key) !== hash) throw new Error('Message ID was already used with different content');
        return false;
      }
      if (pending.length >= maxMessages) throw new Error(`Inbox is full (${maxMessages} messages); read it before sending more`);
      const next = [...pending, accepted];
      const seen = new Map(receipts).set(key, hash);
      if (seen.size > maxReceipts) {
        const pendingKeys = new Set(next.map(messageKey));
        for (const old of seen.keys()) {
          if (!pendingKeys.has(old)) seen.delete(old);
          if (seen.size <= maxReceipts) break;
        }
      }
      persist(next, seen); // synchronous and durable before caller can acknowledge
      pending = next;
      receipts = seen;
      if (accepted.delivery !== 'fyi') arrivalGeneration++;
      if (waiters.size) wake();
      else if (accepted.delivery !== 'fyi') schedule();
      return true;
    },

    notice(text) {
      ensureOpen();
      const value = String(text);
      const bytes = Buffer.byteLength(value);
      if (notices.length >= MAX_NOTICES || noticeBytes + bytes > MAX_NOTICE_BYTES) {
        noticeOverflow = Math.min(Number.MAX_SAFE_INTEGER, noticeOverflow + 1);
      } else {
        notices.push(value);
        noticeBytes += bytes;
      }
      wake();
    },

    /**
     * In-flight pushes are reserved until success/failure; reads cannot duplicate
     * them. A native turn hook may consume one automatic-sized batch, preserving
     * FYI, uncertain messages, notices and counters for an explicit MCP read.
     */
    take({ autoOnly = false } = {}) {
      ensureOpen();
      if (typeof autoOnly !== 'boolean') throw new Error('autoOnly must be a boolean');
      const messages = autoOnly
        ? nextBatch(pushable().filter(message => !activeBatch?.has(messageKey(message))))
        : available();
      const unconfirmed = messages.filter((m) => uncertain.has(messageKey(m))).length;
      const tooLarge = messages.filter((m) => oversized.has(messageKey(m))).length;
      if (messages.length) {
        const takenKeys = new Set(messages.map(messageKey));
        const remaining = pending.filter(message => !takenKeys.has(messageKey(message)));
        persist(remaining, receipts);
        pending = remaining;
        for (const message of messages) {
          const key = messageKey(message);
          uncertain.delete(key);
          oversized.delete(key);
          failedAt.delete(key);
        }
      }
      if (autoOnly) {
        const taken = { messages: messages.map(message => ({ ...message })), notices: [], pushedSinceRead: 0 };
        if (messages.length) notifySpaceAvailable();
        return taken;
      }
      const updates = notices.splice(0);
      if (noticeOverflow) updates.push(`${noticeOverflow} additional delivery updates exceeded inbox notice limits; their text was not retained.`);
      noticeBytes = 0;
      noticeOverflow = 0;
      const taken = { messages: messages.map((m) => ({ ...m })), notices: updates, pushedSinceRead,
        ...(activeBatch?.size && { pushing: activeBatch.size }), ...(unconfirmed && { unconfirmed }),
        ...(tooLarge && { oversized: tooLarge }) };
      pushedSinceRead = 0;
      if (messages.length) notifySpaceAvailable();
      return taken;
    },

    async wait(seconds, signal) {
      ensureOpen();
      if (available().length === 0 && notices.length === 0 && noticeOverflow === 0 && pushedSinceRead === 0 && seconds > 0 && !signal?.aborted) {
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timeout);
            signal?.removeEventListener('abort', done);
            waiters.delete(done);
            resolve();
          };
          const timeout = setTimeout(done, seconds * 1000);
          signal?.addEventListener('abort', done, { once: true });
          waiters.add(done);
        });
      }
      if (closed) return { messages: [], notices: [], pushedSinceRead: 0 };
      if (signal?.aborted) {
        schedule(); // add() may have reserved delivery for this now-cancelled reader
        return { messages: [], notices: [], pushedSinceRead: 0 };
      }
      return this.take();
    },

    status: () => ({ unread: available().length, notices: notices.length + (noticeOverflow ? 1 : 0), waiting: waiters.size,
      pushing: activeBatch?.size ?? 0, unconfirmed: uncertain.size, lastPushError,
      ...(oversized.size && { oversized: oversized.size }) }),

    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      wake();
      if (uncertaintyDirty && store) {
        try { persist(pending, receipts); }
        catch (err) { reportPushError(new Error(`Could not persist no-retry state during shutdown: ${err.message}; restart may replay these messages`)); }
      }
      store?.close();
    },
  };
  if (journalPath !== undefined) inbox.enablePersistence(journalPath);
  return inbox;
}
