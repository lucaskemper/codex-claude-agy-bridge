/**
 * Antigravity (agy) host helpers:
 * - Detects whether an Antigravity (`agy`) process started this server.
 * - Discovers the parent process working folder (`projectDir`) and active `conversationId`
 *   from one presence lock held by that parent, or an explicit AGY_CONVERSATION_ID.
 *   A shared workspace or a recent-conversation cache is never a session identity.
 * - Pushes incoming messages from Claude Code directly into the active Antigravity conversation
 *   using `~/.gemini/antigravity-cli/bin/agentapi send-message <conversationId> <text>`,
 *   triggering reactive wakeup just like `codex queue` does in Codex.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readProcStart } from './peer.mjs';

const execFileAsync = promisify(execFile);

const QUEUE_TIMEOUT_MS = 30_000;
/** Longer messages stay in the inbox: argv has a size limit, and a turn that long is unwieldy */
export const MAX_PUSH_CHARS = 100_000;
const CONV_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGY_PROC_RE = /(?:^|[\\/])(?:agy|antigravity)(?:\b|$)/i;

export function agyDataDir(env = process.env) {
  return env.AGY_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

export function defaultAgentApiBin(env = process.env) {
  return env.AGENTAPI_BIN || path.join(agyDataDir(env), 'bin', 'agentapi');
}

/** Native CLI hooks do not always inherit the authenticated local API context. */
export function canPush(env = process.env) {
  return Boolean(env.AGENTAPI_BIN || (env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN));
}

/**
 * Prefer the native CLI entrypoint over AGY's generated agentapi shell wrapper.
 * The wrapper can retain the path of a deleted executable after an AGY update.
 * An explicit AGENTAPI_BIN remains authoritative; never retry a send through a
 * different command, because the first attempt may already have been accepted.
 */
export async function resolveAgentApiCommand({ env = process.env, parentExe } = {}) {
  if (env.AGENTAPI_BIN !== undefined) return env.AGENTAPI_BIN;
  if (env.AGY_CLI_PATH !== undefined) return { bin: env.AGY_CLI_PATH, args: ['agentapi'] };

  const candidates = [];
  if (typeof parentExe === 'string' && path.isAbsolute(parentExe) && AGY_PROC_RE.test(parentExe)) {
    // Prefer the stable launcher next to a versioned/retired parent executable.
    for (const name of ['agy', 'antigravity']) candidates.push(path.join(path.dirname(parentExe), name));
    candidates.push(parentExe);
  }
  for (const dir of (env.PATH || '').split(path.delimiter).filter((dir) => path.isAbsolute(dir))) {
    for (const name of ['agy', 'antigravity']) candidates.push(path.join(dir, name));
  }
  for (const bin of new Set(candidates)) {
    try {
      await fs.promises.access(bin, fs.constants.X_OK);
      const { stdout, stderr } = await execFileAsync(bin, ['agentapi', '--help'], {
        timeout: 3000, maxBuffer: 64 * 1024, env,
      });
      const help = stdout + stderr;
      if (/Usage: agentapi\b/.test(help) && /\bsend-message\b/.test(help) && /\bget-conversation-metadata\b/.test(help)) {
        return { bin, args: ['agentapi'] };
      }
    } catch {
      // Discovery is read-only. Unknown or missing native entrypoints use the wrapper.
    }
  }
  return defaultAgentApiBin(env);
}

function agentApiCommand(command) {
  if (typeof command === 'string' && command && !command.includes('\0')) return { bin: command, args: [] };
  if (command && typeof command.bin === 'string' && command.bin && !command.bin.includes('\0') &&
      Array.isArray(command.args) && command.args.length === 1 && command.args[0] === 'agentapi') {
    return { bin: command.bin, args: ['agentapi'] };
  }
  throw new Error('Invalid Antigravity agentapi command.');
}

function reportedFailure(stdout) {
  let result;
  try { result = JSON.parse(stdout); } catch { return undefined; }
  for (const value of [result, result?.response]) {
    if (value && (value.error || value.ok === false || value.success === false)) {
      return value.error?.message ?? value.error ?? value.message ?? 'command reported failure';
    }
  }
  return undefined;
}

function pushFailure(detail, text, uncertain = false) {
  // A native RPC transport failure does not establish whether the peer accepted
  // the request. Retain it for explicit reconciliation instead of duplicating it.
  uncertain ||= /\bcode\s*=\s*(?:Unavailable|DeadlineExceeded|Internal|Unknown|Canceled|Cancelled|DataLoss)\b/i.test(String(detail));
  const summary = String(detail).replaceAll(text, '[message redacted]')
    .replaceAll(JSON.stringify(text).slice(1, -1), '[message redacted]')
    .trim().split('\n').slice(-3).join(' ').slice(0, 512);
  const failure = new Error(`agentapi send-message ${uncertain ? 'completion is unconfirmed' : 'failed'}: ${summary}`);
  if (uncertain) failure.deliveryUncertain = true;
  return failure;
}

export function validateConversationId(id) {
  if (typeof id !== 'string' || !CONV_ID_RE.test(id)) {
    throw new Error('An exact Antigravity conversation UUID is required; set AGY_CONVERSATION_ID or pass conversationId metadata.');
  }
  return id.toLowerCase();
}

/**
 * Short Unix control socket path for an Antigravity conversation (stays well under macOS's 104-byte sun_path limit).
 */
export function controlSocketDir(env = process.env) {
  return env.CLAUDE_BRIDGE_SOCKET_DIR || `/tmp/cc-bridge-${process.getuid()}`;
}

/** Refuse shared or symlinked control directories rather than changing their permissions. */
export function ensureControlSocketDir(env = process.env) {
  const dir = controlSocketDir(env);
  if (!path.isAbsolute(dir)) throw new Error('CLAUDE_BRIDGE_SOCKET_DIR must be an absolute path.');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw new Error(`Control socket directory must be owned by this user, mode 0700, and not a symlink: ${dir}`);
  }
  return dir;
}

export function controlSocketPathFor(conversationId, env = process.env) {
  const dir = controlSocketDir(env);
  if (!path.isAbsolute(dir)) throw new Error('CLAUDE_BRIDGE_SOCKET_DIR must be an absolute path.');
  const socketPath = path.join(dir, `agy-${validateConversationId(conversationId)}.ctrl`);
  if (Buffer.byteLength(socketPath) > 103) {
    throw new Error('Control socket path is too long; set CLAUDE_BRIDGE_SOCKET_DIR to a shorter private directory.');
  }
  return socketPath;
}

/** Only descriptors held by the parent in this host's actual presence directory count. */
function conversationFromFiles(files, env) {
  const dir = path.resolve(agyDataDir(env), 'presence');
  const ids = new Set();
  for (const file of files) {
    if (path.dirname(file) !== dir || !file.endsWith('.lock')) continue;
    const id = path.basename(file, '.lock');
    if (!CONV_ID_RE.test(id)) continue;
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && stat.uid === process.getuid()) ids.add(id.toLowerCase());
    } catch {
      // A deleted presence file cannot establish identity.
    }
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

async function inspectParentProcess(pid, platform, env) {
  if (platform === 'linux') {
    const [exe, cwd, cmdline, fdNames] = await Promise.all([
      fs.promises.readlink(`/proc/${pid}/exe`).catch(() => undefined),
      fs.promises.readlink(`/proc/${pid}/cwd`).catch(() => undefined),
      fs.promises.readFile(`/proc/${pid}/cmdline`, 'utf8').then((s) => s.split('\0').join(' '), () => ''),
      fs.promises
        .readdir(`/proc/${pid}/fd`)
        .then((fds) => Promise.all(fds.map((fd) => fs.promises.readlink(`/proc/${pid}/fd/${fd}`).catch(() => ''))))
        .catch(() => []),
    ]);
    const conversationId = conversationFromFiles(fdNames, env);
    return { exe, cwd, command: cmdline, conversationId };
  }

  const [exe, command, lsofOut] = await Promise.all([
    execFileAsync('ps', ['-o', 'comm=', '-p', String(pid)], { timeout: 3000 }).then((r) => r.stdout.trim(), () => undefined),
    execFileAsync('ps', ['-o', 'command=', '-p', String(pid)], { timeout: 3000 }).then((r) => r.stdout.trim(), () => ''),
    execFileAsync('lsof', ['-a', '-p', String(pid), '-Fn'], { timeout: 3000 }).then((r) => r.stdout, () => ''),
  ]);

  let cwd;
  const files = [];
  const lines = lsofOut.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === 'fcwd' && lines[i + 1]?.startsWith('n')) {
      cwd = lines[i + 1].slice(1);
    }
    if (line.startsWith('n')) {
      files.push(line.slice(1));
    }
  }
  return { exe, cwd, command, conversationId: conversationFromFiles(files, env) };
}

async function parentPidOf(pid, platform) {
  try {
    if (platform === 'linux') {
      const status = await fs.promises.readFile(`/proc/${pid}/status`, 'utf8');
      return Number(status.match(/^PPid:\s*(\d+)$/m)?.[1]);
    }
    const { stdout } = await execFileAsync('ps', ['-o', 'ppid=', '-p', String(pid)], { timeout: 3000 });
    return Number(stdout.trim());
  } catch {
    return undefined;
  }
}

const isNativeAgy = (info) => typeof info.exe === 'string' && path.isAbsolute(info.exe) && AGY_PROC_RE.test(info.exe);

/** A command hook may have a shell parent. Walk only its own bounded ancestry. */
export async function findNativeHost({ ppid = process.ppid, platform = process.platform, env = process.env,
  inspect = inspectParentProcess, parentOf = parentPidOf } = {}) {
  const seen = new Set();
  let pid = ppid;
  for (let depth = 0; depth < 8 && Number.isSafeInteger(pid) && pid > 1 && !seen.has(pid); depth++) {
    seen.add(pid);
    const info = await inspect(pid, platform, env);
    if (isNativeAgy(info)) return { ...info, pid };
    pid = await parentOf(pid, platform);
  }
  return undefined;
}

/**
 * Returns true if the parent process looks like Antigravity (`agy`).
 */
export async function isAgyParent({ ppid = process.ppid, platform = process.platform } = {}) {
  try {
    if (platform === 'linux') {
      const [exe, cmdline] = await Promise.all([
        fs.promises.readlink(`/proc/${ppid}/exe`).catch(() => ''),
        fs.promises.readFile(`/proc/${ppid}/cmdline`, 'utf8').then((s) => s.split('\0').join(' '), () => ''),
      ]);
      return AGY_PROC_RE.test(exe) || AGY_PROC_RE.test(cmdline);
    }
    const [exe, command] = await Promise.all([
      execFileAsync('ps', ['-o', 'comm=', '-p', String(ppid)], { timeout: 3000 }).then((r) => r.stdout.trim(), () => ''),
      execFileAsync('ps', ['-o', 'command=', '-p', String(ppid)], { timeout: 3000 }).then((r) => r.stdout.trim(), () => ''),
    ]);
    return AGY_PROC_RE.test(exe) || AGY_PROC_RE.test(command);
  } catch {
    return false;
  }
}

/**
 * Compatibility helper: neither cached workspaces nor globally visible presence files
 * establish which conversation owns this process, even when only one is visible.
 */
export function fallbackConversationInfo(preferredCwd) {
  return { conversationId: undefined, cwd: preferredCwd };
}

/**
 * Inspect the Antigravity process that started this bridge.
 */
export async function inspectHost({ ppid = process.ppid, platform = process.platform, env = process.env } = {}) {
  const explicitIds = [env.AGY_CONVERSATION_ID, env.ANTIGRAVITY_CONVERSATION_ID]
    .filter((id) => id !== undefined).map(validateConversationId);
  if (new Set(explicitIds).size > 1) throw new Error('Conflicting Antigravity conversation IDs in the environment.');
  const explicitId = explicitIds[0];
  let info = {};
  try {
    info = await inspectParentProcess(ppid, platform, env);
  } catch {
    // Discovery failure must never select another conversation.
  }

  const native = isNativeAgy(info) ? { ...info, pid: ppid } : await findNativeHost({ ppid, platform, env });
  if (native) {
    if (info.conversationId && native.conversationId && info.conversationId !== native.conversationId) {
      throw new Error('Conflicting Antigravity presence identities in the host ancestry.');
    }
    info = { ...native, conversationId: native.conversationId || info.conversationId };
  }

  if (explicitId && info.conversationId && explicitId !== info.conversationId) {
    throw new Error('AGY_CONVERSATION_ID conflicts with the Antigravity parent presence identity.');
  }
  const agentApiBin = await resolveAgentApiCommand({ env, parentExe: info.exe });
  const conversationId = explicitId || info.conversationId;
  let projectDir = env.AGY_PROJECT_DIR || info.cwd;

  if (conversationId && !projectDir) {
    projectDir = await conversationCwd(agentApiBin, conversationId);
  }

  return {
    agentApiBin,
    conversationId,
    projectDir: projectDir || process.cwd(),
    ...(native && { hostPid: native.pid, hostProcStart: await readProcStart(native.pid, platform), hostExe: native.exe }),
  };
}

export function conversationIdOf(meta, fallbackId) {
  const conversationId = meta?.conversationId === undefined ? undefined : validateConversationId(meta.conversationId);
  const threadId = meta?.threadId === undefined ? undefined : validateConversationId(meta.threadId);
  if (conversationId && threadId && conversationId !== threadId) {
    throw new Error('Conflicting Antigravity conversationId and threadId metadata.');
  }
  const id = conversationId ?? threadId ?? fallbackId;
  return id === undefined ? undefined : validateConversationId(id);
}

/**
 * Query `agentapi get-conversation-metadata <conversationId>` to resolve its workspace directory.
 */
export async function conversationCwd(agentApiBin, conversationId) {
  if (!CONV_ID_RE.test(conversationId ?? '')) return undefined;
  try {
    const command = agentApiCommand(agentApiBin);
    const { stdout } = await execFileAsync(command.bin, [...command.args, 'get-conversation-metadata', conversationId], {
      timeout: 5000,
    });
    const parsed = JSON.parse(stdout);
    const uri =
      parsed?.response?.conversationMetadata?.metadata?.workspaceUris?.[0] ??
      parsed?.response?.conversationMetadata?.metadata?.workspaces?.[0]?.workspaceFolderAbsoluteUri;
    if (typeof uri === 'string' && uri.startsWith('file://')) {
      return fileURLToPath(uri);
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Push `text` into an active Antigravity conversation via `agentapi send-message`.
 */
export async function queueMessage(agentApiBin, conversationId, text, title = 'Claude Code') {
  const id = validateConversationId(conversationId);
  const command = agentApiCommand(agentApiBin);
  if (typeof text !== 'string' || !text.trim() || text.includes('\0') || Buffer.byteLength(text) > MAX_PUSH_CHARS) {
    throw new Error('Antigravity push text must be nonempty, contain no NUL, and fit the 100,000-byte argument limit.');
  }
  if (text.startsWith('-')) {
    throw new Error('Antigravity push text must not start with an option; wrap peer messages with formatPush.');
  }
  if (typeof title !== 'string' || title.includes('\0') || Buffer.byteLength(title) > 1024) {
    throw new Error('Invalid Antigravity push title.');
  }
  let stdout;
  try {
    ({ stdout } = await execFileAsync(command.bin, [...command.args, 'send-message', `--title=${title}`, id, text], {
      timeout: QUEUE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    }));
  } catch (err) {
    const uncertain = Boolean(err.killed || err.signal || err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    // execFile's default error message contains argv, including the private message.
    const detail = reportedFailure(err.stdout) ?? (err.stderr || err.code || 'command exited unsuccessfully');
    throw pushFailure(detail, text, uncertain);
  }
  // Some agentapi versions report a structured failure without a nonzero exit.
  // Plain-text success remains compatible.
  const detail = reportedFailure(stdout);
  if (detail !== undefined) throw pushFailure(detail, text);
}

export { formatPush } from './message.mjs';
