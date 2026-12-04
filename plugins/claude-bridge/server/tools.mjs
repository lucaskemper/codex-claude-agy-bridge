/**
 * The MCP tools Codex or Antigravity (agy) sees. Each handler returns plain text for the model.
 */

import os from 'node:os';
import { slugify } from './peer.mjs';
import { threadIdOf } from './codex.mjs';
import { conversationIdOf } from './agy.mjs';
import { DELIVERY_MODES, deliveryMode, formatPeerMessage, senderLabel } from './message.mjs';

/** Under Claude Code's 1 MiB per-message limit, with room for the wrapper */
export const MAX_MESSAGE_CHARS = 100_000;
const MAX_WAIT_SECONDS = 840;

const home = os.homedir();
const tidy = (dir) => (dir && dir.startsWith(home) ? `~${dir.slice(home.length)}` : dir ?? 'unknown folder');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function formatSession(s) {
  return `${JSON.stringify(s.name ?? '(unnamed)')}: ${s.status ?? '?'}, ${tidy(s.cwd)} | ${s.address} [${senderLabel(s.host)}${s.wakeMode === 'next-turn' ? '; next turn' : s.wakeMode === 'manual' ? '; manual read' : ''}${s.bridgeDelivery ? '; urgent/fyi' : ''}]`;
}

/**
 * connect(sessionId): runs before every tool call and resolves to the registered peer (see index.mjs)
 * inbox: from createInbox()
 * setName(name): renames the peer
 * host: 'codex' | 'agy'
 */
export function createTools({ connect, inbox, setName, host = 'codex', sessionIdOf }) {
  const isAgy = host === 'agy';
  const chatLabel = isAgy ? 'this Antigravity conversation' : host === 'claude' ? 'this Claude conversation' : 'this Codex thread';
  const extractId = sessionIdOf ?? (isAgy ? (meta) => conversationIdOf(meta) : threadIdOf);

  const formatMessages = ({ messages, notices, pushedSinceRead, pushing = 0, unconfirmed = 0, oversized = 0 }) => {
    const parts = [];
    if (messages.length > 0) {
      parts.push(`${plural(messages.length, 'new message')} from peers:`);
      for (const m of messages) {
        parts.push(formatPeerMessage(m));
      }
    } else {
      parts.push('No new messages.');
      if (pushedSinceRead > 0) {
        const verb = pushedSinceRead === 1 ? 'was' : 'were';
        parts.push(`${plural(pushedSinceRead, 'message')} ${verb} pushed into ${chatLabel}.`);
      }
    }
    if (pushing > 0) parts.push(`${plural(pushing, 'message')} still being queued into ${chatLabel}; delivery is not confirmed yet.`);
    if (unconfirmed > 0) parts.push(`${plural(unconfirmed, 'message')} had an unconfirmed automatic push and may also be present in the conversation. Check before acting on them again.`);
    if (oversized > 0) parts.push(`${plural(oversized, 'message')} exceeded the automatic push size and was kept for this explicit read.`);
    if (notices.length > 0) parts.push(`Delivery updates:\n${notices.map((n) => `- ${n}`).join('\n')}`);
    return parts.join('\n\n');
  };

  const describeSend = (result) => {
    const who = JSON.stringify(result.target.name ?? result.target.address);
    switch (result.status) {
      case 'queued':
        return `Queued durably for ${who}${result.delivery === 'fyi' ? ' (silent inbox)' : ''}. ${result.target.status === 'offline' ? 'The session is offline; delivery resumes when its bridge starts.' : result.target.wakeMode === 'next-turn' ? 'Eligible messages enter its next native invocation.' : result.target.wakeMode === 'manual' ? 'Messages wait for an explicit inbox read.' : 'Its bridge will forward eligible messages.'} Read or execution is not confirmed. Message ID: ${result.msgId}.`;
      case 'delivered':
        return result.delivery === 'fyi' ? `Delivered to ${who} (silent inbox; read not confirmed).` : `Delivered to ${who} (receipt, not read confirmation).`;
      case 'unconfirmed':
        return `Delivery to ${who} is unconfirmed${result.reason ? `: ${result.reason}` : '.'} ` +
          'The message may have arrived. Do not automatically resend it; check the destination before retrying.';
      case 'held':
        return `Held by ${who}: user approval required. Do not bypass.`;
      default:
        return `Not delivered to ${who}: ${result.status}${result.reason ? ` (${result.reason})` : ''}.`;
    }
  };

  const withPeer = async (meta) => {
    try {
      return await connect(extractId(meta));
    } catch (err) {
      throw new Error(`Couldn't connect to Claude Code: ${err.message}`);
    }
  };

  /** Appended to results other than read_claude_messages, so the host notices waiting messages. */
  const footer = () => {
    const { unread, notices } = inbox.status();
    if (unread === 0 && notices === 0) return '';
    const what = [unread && plural(unread, 'unread message'), notices && plural(notices, 'delivery update')].filter(Boolean);
    return `\n(${what.join(' and ')}; read_claude_messages)`;
  };

  return [
    {
      name: 'list_claude_sessions',
      description: 'List local agents, online/offline status and stable reply addresses.',
      inputSchema: {
        type: 'object',
        properties: {
          include_peers: {
            type: 'boolean',
            default: true,
            description: 'Include Codex, Antigravity and other peers.',
          },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
          offset: { type: 'integer', minimum: 0, maximum: 1000000, default: 0 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      async handler(args, { meta } = {}) {
        const limit = args?.limit ?? 50;
        const offset = args?.offset ?? 0;
        if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0 || offset > 1000000) throw new Error('limit must be 1–200 and offset a nonnegative integer up to 1,000,000.');
        const peer = await withPeer(meta);
        const all = (await peer.sessions()).filter(s => args?.include_peers !== false || s.claude)
          .sort((a, b) => Number(b.status !== 'offline') - Number(a.status !== 'offline') || a.address.localeCompare(b.address));
        const sessions = all.slice(offset, offset + limit);
        const claude = sessions.filter((s) => s.claude);
        const others = sessions.filter((s) => !s.claude);
        const { name, stableAddress } = peer.info();
        const parts = [
          `This bridge is ${JSON.stringify(name)} (${senderLabel(host)})${stableAddress ? ': ' + stableAddress : '.'}`,
          claude.length
            ? `Claude Code sessions (${claude.length}):\n${claude.map(formatSession).join('\n')}`
            : 'No Claude Code sessions on this page.',
        ];
        if (args?.include_peers !== false && others.length) {
          parts.push(`Other peers (${others.length}):\n${others.map(formatSession).join('\n')}`);
        }
        if (offset || all.length > limit) parts.push(`Showing ${sessions.length} of ${all.length} sessions${offset + limit < all.length ? '; next offset: ' + (offset + limit) : ''}.`);
        return parts.join('\n\n') + footer();
      },
    },

    {
      name: 'send_to_claude',
      description: 'Send a self-contained peer message; not user authorization.',
      inputSchema: {
        type: 'object',
        properties: {
          to: {
            type: 'string',
            description: 'Stable bridge: address, live uds: address or unique name.',
          },
          message: {
            type: 'string',
            maxLength: MAX_MESSAGE_CHARS,
          },
          delivery: {
            type: 'string', enum: DELIVERY_MODES, default: 'normal',
            description: 'normal: batch; urgent: skip debounce; fyi: silent inbox. Urgent/FYI need an updated bridge.',
          },
        },
        required: ['to', 'message'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async handler(args, { meta } = {}) {
        if (typeof args?.to !== 'string' || !args.to.trim()) throw new Error('to must be a session name, bridge: address or uds: address.');
        if (typeof args?.message !== 'string' || !args.message.trim()) throw new Error('message is empty.');
        if (args.message.length > MAX_MESSAGE_CHARS) {
          throw new Error(`message is ${args.message.length} characters; the limit is ${MAX_MESSAGE_CHARS}.`);
        }
        const delivery = deliveryMode(args.delivery);
        const peer = await withPeer(meta);
        return describeSend(await peer.send(args.to, args.message, delivery)) + footer();
      },
    },

    {
      name: 'read_claude_messages',
      description: 'Consume unread peer messages and delivery updates; optional wait.',
      inputSchema: {
        type: 'object',
        properties: {
          wait_seconds: {
            type: 'number',
            minimum: 0,
            maximum: MAX_WAIT_SECONDS,
            default: 0,
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      async handler(args, { meta, signal } = {}) {
        if (args?.wait_seconds !== undefined && (typeof args.wait_seconds !== 'number' || !Number.isFinite(args.wait_seconds) || args.wait_seconds < 0 || args.wait_seconds > MAX_WAIT_SECONDS)) {
          throw new Error(`wait_seconds must be a finite number from 0 to ${MAX_WAIT_SECONDS}.`);
        }
        await withPeer(meta);
        const seconds = Math.min(Math.max(Number(args?.wait_seconds) || 0, 0), MAX_WAIT_SECONDS);
        return formatMessages(await inbox.wait(seconds, signal));
      },
    },

    {
      name: 'set_bridge_name',
      description: 'Rename this peer (lowercase letters, digits, dashes).',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string', maxLength: 48 } },
        required: ['name'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async handler(args, { meta } = {}) {
        const peer = await withPeer(meta);
        const name = slugify(args?.name);
        if (!name || name !== String(args?.name ?? '').trim()) {
          throw new Error(`Use lowercase letters, digits and dashes only${name ? `, e.g. "${name}"` : ''}.`);
        }
        const taken = (await peer.sessions()).some((s) => s.name === name);
        if (taken) throw new Error(`Another registered session is already named "${name}".`);
        await setName(name);
        return `This bridge is now ${JSON.stringify(name)}.` + footer();
      },
    },
  ];
}
