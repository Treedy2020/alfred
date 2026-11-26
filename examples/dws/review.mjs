// Command handler. Persist one reply draft, then acknowledge the local delivery.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { jsonLines, writeRecord } from '../../src/ndjson.mjs';

const directory = process.argv[2];
if (!directory) throw new Error('Pass a draft directory');
for await (const record of jsonLines(process.stdin)) {
  const { delivery_id: id, message } = record.value ?? {};
  if (record.error || !Number.isSafeInteger(id) || message?.provider !== 'dingtalk') throw new Error('Invalid delivery');
  const key = createHash('sha256').update(JSON.stringify([
    message.provider, message.account_id, message.channel_id, message.message_id,
  ])).digest('hex');
  const draft = {
    message,
    preview_argv: ['dws', 'chat', '+messages-reply', '--profile', message.account_id,
      '--group', message.channel_id, '--message-id', message.message_id, '--content', '收到，我会查看。',
      '--idempotency-key', key, '--dry-run'],
  };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = join(directory, '.' + randomUUID() + '.tmp');
  try {
    await writeFile(staging, JSON.stringify(draft, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(staging, join(directory, key + '.json'));
  } finally {
    await rm(staging, { force: true });
  }
  await writeRecord(process.stdout, { ack: id });
}
