// Opaque IDs are scoped by the adapter, account and conversation. Never derive them from display names.
export function identifier(value, field) {
  if (typeof value !== 'string' || !value.trim() || [...value].length > 1024 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError('Invalid ' + field);
  }
  return value;
}

function string(value, field, maxBytes) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > maxBytes) throw new TypeError('Invalid ' + field);
  return value;
}

export function normalizeMessage(input) {
  if (input?.version !== 1) throw new TypeError('Expected message version 1');
  const message = { version: 1 };
  for (const field of ['provider', 'account_id', 'channel_id', 'message_id']) {
    message[field] = identifier(input[field], field);
  }
  message.text = string(input.text, 'text', 128 * 1024);
  for (const field of ['sender_id', 'thread_id', 'reply_to_id']) {
    if (input[field] != null && input[field] !== '') message[field] = identifier(input[field], field);
  }
  if (input.sender != null) message.sender = string(input.sender, 'sender', 4096);
  if (input.timestamp_ms != null) {
    if (!Number.isSafeInteger(input.timestamp_ms) || input.timestamp_ms < 0) throw new TypeError('Invalid timestamp_ms');
    message.timestamp_ms = input.timestamp_ms;
  }
  if (input.attachments != null) {
    if (!Array.isArray(input.attachments) || input.attachments.length > 64) throw new TypeError('Invalid attachments');
    message.attachments = input.attachments.map(item => {
      const reference = { type: identifier(item?.type, 'attachment type') };
      if (item.id != null) reference.id = string(item.id, 'attachment id', 4096);
      if (item.name != null) reference.name = string(item.name, 'attachment name', 4096);
      return reference;
    });
  }
  return message;
}

export function compileRoutes(rules) {
  if (!Array.isArray(rules)) throw new TypeError('Expected a routes array');
  const scopes = new Map();
  for (const rule of rules) {
    const scope = ['provider', 'account_id', 'channel_id'].map(field => identifier(rule?.[field], 'route ' + field));
    const target = identifier(rule.target, 'route target');
    let senders;
    if (rule.sender_ids !== undefined) {
      if (!Array.isArray(rule.sender_ids) || !rule.sender_ids.length) throw new TypeError('Expected nonempty sender_ids');
      senders = new Set(rule.sender_ids.map(id => identifier(id, 'route sender_id')));
    }
    const key = JSON.stringify(scope);
    if (!scopes.has(key)) scopes.set(key, []);
    scopes.get(key).push({ target, senders });
  }
  return message => {
    const key = JSON.stringify([message.provider, message.account_id, message.channel_id]);
    const targets = new Set();
    for (const { target, senders } of scopes.get(key) ?? []) {
      if (!senders || senders.has(message.sender_id)) targets.add(target);
    }
    return targets;
  };
}
