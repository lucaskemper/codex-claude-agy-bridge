/**
 * The MCP tools Codex or Antigravity (agy) sees. Each handler returns plain text for the model.
 */

import os from 'node:os';
import { slugify } from './peer.mjs';
import { threadIdOf } from './codex.mjs';
import { conversationIdOf } from './agy.mjs';
import { DELIVERY_MODES, deliveryMode, formatPeerMessage } from './message.mjs';

/** Under Claude Code's 1 MiB per-message limit, with room for the wrapper */
export const MAX_MESSAGE_CHARS = 100_000;
const MAX_WAIT_SECONDS = 840;

const home = os.homedir();
const tidy = (dir) => (dir && dir.startsWith(home) ? `~${dir.slice(home.length)}` : dir ?? 'unknown folder');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function formatSession(s) {
  return `${JSON.stringify(s.name ?? '(unnamed)')}: ${s.status ?? '?'}, ${tidy(s.cwd)} | ${s.address}${s.bridgeDelivery ? ' [urgent/fyi]' : ''}`;
}

/**
 * connect(sessionId): runs before every tool call and resolves to the registered peer (see index.mjs)
 * inbox: from createInbox()
 * setName(name): renames the peer
 * host: 'codex' | 'agy'
 */
export function createTools({ connect, inbox, setName, host = 'codex', sessionIdOf }) {
  const isAgy = host === 'agy';
  const chatLabel = isAgy ? 'this Antigravity conversation' : 'this Codex thread';
  const extractId = sessionIdOf ?? (isAgy ? (meta) => conversationIdOf(meta) : threadIdOf);

  const formatMessages = ({ messages, notices, pushedSinceRead, pushing = 0, unconfirmed = 0 }) => {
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
    if (notices.length > 0) parts.push(`Delivery updates:\n${notices.map((n) => `- ${n}`).join('\n')}`);
    return parts.join('\n\n');
  };

  const describeSend = (result) => {
    const who = JSON.stringify(result.target.name ?? result.target.address);
    switch (result.status) {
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
      description: 'List local sessions and exact reply addresses.',
      inputSchema: {
        type: 'object',
        properties: {
          include_peers: {
            type: 'boolean',
            description: 'Include Codex, Antigravity and other peers.',
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      async handler(args, { meta } = {}) {
        const peer = await withPeer(meta);
        const sessions = await peer.sessions();
        const claude = sessions.filter((s) => s.claude);
        const others = sessions.filter((s) => !s.claude);
        const { name } = peer.info();
        const parts = [
          `This bridge is ${JSON.stringify(name)}.`,
          claude.length
            ? `Claude Code sessions (${claude.length}):\n${claude.map(formatSession).join('\n')}`
            : 'No Claude Code sessions are running.',
        ];
        if (args?.include_peers && others.length) {
          parts.push(`Other peers (${others.length}):\n${others.map(formatSession).join('\n')}`);
        }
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
            description: 'Exact uds: address or unique name.',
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
        if (typeof args?.to !== 'string' || !args.to.trim()) throw new Error('to must be a session name or uds: address.');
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
        if (taken) throw new Error(`Another live session is already named "${name}".`);
        setName(name);
        return `This bridge is now ${JSON.stringify(name)}.` + footer();
      },
    },
  ];
}
