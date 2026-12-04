/** Exact session addressing and the private per-session control endpoint. */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureControlSocketDir } from './agy.mjs';
import { callControl } from './cli.mjs';
import { readProcStart } from './peer.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function sessionIdentity(host, sessionId) {
  if (!['codex', 'agy', 'claude'].includes(host)) throw new Error('Unknown bridge host.');
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) throw new Error(`An exact ${host} session UUID is required.`);
  return { host, sessionId: sessionId.toLowerCase() };
}

export function sessionControlPath(host, sessionId, env = process.env) {
  const id = sessionIdentity(host, sessionId);
  const dir = env.CLAUDE_BRIDGE_SOCKET_DIR || `/tmp/cc-bridge-${process.getuid()}`;
  if (!path.isAbsolute(dir)) throw new Error('Control directory must be absolute.');
  const file = path.join(dir, `${id.host}-${id.sessionId}.ctrl`);
  if (Buffer.byteLength(file) > 103) throw new Error('Control path too long; use a shorter private CLAUDE_BRIDGE_SOCKET_DIR.');
  return file;
}

export async function controlIsLive(file) {
  try {
    const s = fs.lstatSync(file);
    if (!s.isSocket() || s.uid !== process.getuid() || (s.mode & 0o077)) throw new Error('Unsafe bridge control endpoint.');
    const d = fs.lstatSync(path.dirname(file));
    if (!d.isDirectory() || d.isSymbolicLink() || d.uid !== process.getuid() || (d.mode & 0o077)) throw new Error('Unsafe bridge control directory.');
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(file);
    const done = (err, live) => { conn.destroy(); err ? reject(err) : resolve(live); };
    conn.once('connect', () => done(null, true));
    conn.once('error', err => ['ENOENT', 'ECONNREFUSED'].includes(err.code) ? done(null, false) : done(err));
    conn.setTimeout(500, () => done(new Error('Bridge endpoint liveness is unconfirmed.')));
  });
}

/** Start only this session's relay. Concurrent starts share its exclusively owned socket. */
export async function ensureSessionRelay(host, sessionId, { cwd, env = process.env } = {}) {
  const id = sessionIdentity(host, sessionId);
  const file = sessionControlPath(host, id.sessionId, env);
  const payload = { tool: 'bridge_ping', host, sessionId: id.sessionId };
  if (await controlIsLive(file)) {
    const status = JSON.parse(await callControl(file, payload, { timeoutMs: 5000 }));
    if (status.host !== host || status.sessionId !== id.sessionId) throw new Error('Control endpoint returned a different session identity.');
    const wantedPid = env.CLAUDE_BRIDGE_OWNER_PID;
    const wantedStart = env.CLAUDE_BRIDGE_OWNER_START;
    if (!wantedPid || !status.ownerPid || (wantedPid === status.ownerPid && wantedStart === status.ownerStart)) return file;
    const owner = Number(status.ownerPid);
    if (!Number.isSafeInteger(owner) || owner < 1 || typeof status.ownerStart !== 'string') throw new Error('Relay owner identity is invalid.');
    let current;
    try { current = await readProcStart(owner); }
    catch (err) {
      try { process.kill(owner, 0); }
      catch (check) { if (check.code !== 'ESRCH') throw new Error('Cannot verify the previous relay owner.'); current = null; }
      if (current !== null) throw new Error('Cannot verify the previous relay owner.');
    }
    if (current === status.ownerStart) throw new Error('This session relay is still owned by another live native process.');
    // Only a proven-dead/reused owner can be replaced. The exact old generation
    // authorizes stopping its relay; it never kills the native process itself.
    await callControl(file, { ...payload, tool: 'bridge_stop', ownerPid: status.ownerPid, ownerStart: status.ownerStart }, { timeoutMs: 5000 });
    for (let n = 0; n < 30 && await controlIsLive(file); n++) await new Promise(resolve => setTimeout(resolve, 50));
    if (await controlIsLive(file)) throw new Error('The old relay has not stopped; replacement was not started.');
  }
  const dir = ensureControlSocketDir(env);
  const logFile = path.join(dir, `${host}-${id.sessionId}.log`);
  const startRelay = () => {
    const fd = fs.openSync(logFile, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    let child;
    try {
      const s = fs.fstatSync(fd);
      if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid() || (s.mode & 0o077)) throw new Error('Unsafe relay log file.');
      child = spawn(process.execPath, [fileURLToPath(new URL('./index.mjs', import.meta.url)), '--daemon'], {
        detached: true, stdio: ['ignore', fd, fd],
        env: { ...env, CLAUDE_BRIDGE_HOST: host, CLAUDE_BRIDGE_SESSION_ID: id.sessionId,
          ...(cwd && { CLAUDE_BRIDGE_PROJECT_DIR: cwd }),
          ...(host === 'agy' && { AGY_CONVERSATION_ID: id.sessionId, ...(cwd && { AGY_PROJECT_DIR: cwd }) }) },
      });
    } finally { fs.closeSync(fd); }
    const attempt = { error: null, exited: false, exitCode: null, signal: null, retryAt: Infinity };
    child.once('error', err => { attempt.error = err; });
    child.once('exit', (code, signal) => {
      attempt.exited = true;
      attempt.exitCode = code;
      attempt.signal = signal;
      attempt.retryAt = Date.now() + 50 + Math.floor(Math.random() * 200);
    });
    child.unref();
    return attempt;
  };
  let attempt = startRelay();
  let starts = 1;
  // Bounded startup rendezvous, never a background message polling loop.
  for (let n = 0; n < 60; n++) {
    if (attempt.error) throw new Error(`Could not start relay: ${attempt.error.code || 'spawn failed'}`);
    await new Promise(resolve => setTimeout(resolve, 50));
    if (await controlIsLive(file)) {
      const status = JSON.parse(await callControl(file, payload, { timeoutMs: 5000 }));
      if (status.host !== host || status.sessionId !== id.sessionId) throw new Error('Control endpoint returned a different session identity.');
      if (env.CLAUDE_BRIDGE_OWNER_PID && status.ownerPid &&
          (env.CLAUDE_BRIDGE_OWNER_PID !== status.ownerPid || env.CLAUDE_BRIDGE_OWNER_START !== status.ownerStart)) {
        throw new Error('Another native process won this relay startup; refusing to attach to its session.');
      }
      return file;
    }
    if (attempt.exited) {
      if (attempt.exitCode !== 75) {
        throw new Error(`Relay startup failed (${attempt.signal || `exit ${attempt.exitCode}`}); inspect ${logFile}.`);
      }
      // The ownership election may safely reject every simultaneous contender.
      // Retry only a completed contention exit, before any caller operation, and
      // stagger retries so the same contenders do not keep rejecting each other.
      if (starts < 6 && Date.now() >= attempt.retryAt) {
        attempt = startRelay();
        starts++;
      }
    }
  }
  throw new Error(`Relay startup timed out; inspect ${logFile}.`);
}
