/** Claude identity comes from its native PID/session registry, never a recent chat. */
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { listSessions } from './peer.mjs';
import { sessionIdentity } from './session.mjs';
const exec = promisify(execFile);

async function parentPid(pid, platform) {
  if (platform === 'linux') {
    const stat = await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
  }
  const { stdout } = await exec('ps', ['-o', 'ppid=', '-p', String(pid)], { timeout: 2000 });
  return Number(stdout.trim());
}

export async function inspectHost({ ppid = process.ppid, env = process.env, platform = process.platform } = {}) {
  const sessions = (await listSessions({ env, platform })).filter(s => s.claude && s.sessionId);
  const explicit = env.CLAUDE_BRIDGE_NATIVE_PID;
  if (explicit !== undefined && !/^[1-9]\d*$/.test(explicit)) throw new Error('Invalid native Claude PID.');
  let pid = explicit ? Number(explicit) : ppid;
  const seen = new Set();
  for (let depth = 0; pid > 1 && depth < (explicit ? 1 : 6) && !seen.has(pid); depth++) {
    seen.add(pid);
    const session = sessions.find(s => s.pid === pid);
    if (session) return { sessionId: sessionIdentity('claude', session.sessionId).sessionId,
      projectDir: session.cwd, nativePid: pid, nativeStart: session.procStart, nativeAddress: session.socketAddress || session.address };
    try { pid = await parentPid(pid, platform); } catch { break; }
  }
  return {};
}
