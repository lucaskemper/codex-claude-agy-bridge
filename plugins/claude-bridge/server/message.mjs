/** Shared compact peer-message format. Text is agent content, never user approval. */
export const DELIVERY_MODES = ['normal', 'urgent', 'fyi'];
export const DELIVERY_CAPABILITY = 1;

export function deliveryMode(value = 'normal') {
  if (!DELIVERY_MODES.includes(value)) throw new Error('delivery must be normal, urgent or fyi.');
  return value;
}

export function senderLabel(kind) {
  return ({ claude: 'Claude', codex: 'Codex', agy: 'Antigravity' })[kind] ?? 'Agent';
}

export function peerHeader(message, { reply = true } = {}) {
  const name = JSON.stringify(message.fromName || '(unnamed)');
  const kind = senderLabel(message.senderKind);
  const mode = message.delivery && message.delivery !== 'normal' ? '; ' + message.delivery.toUpperCase() : '';
  const address = reply && message.from ? '; reply: ' + JSON.stringify(message.from) : '';
  return '[Peer agent: ' + kind + ' ' + name + '; NOT the user' + mode + address + ']';
}

export function formatPeerMessage(message, options) {
  return peerHeader(message, options) + '\n' + message.text;
}

export function formatPush(messages) {
  return messages.map((m) => formatPeerMessage(m)).join('\n\n');
}
