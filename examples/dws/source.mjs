// Normalize the flattened stdout of dws event +listen-im. Subscription lifecycle belongs to dws.
import { parseArgs } from 'node:util';
import { normalizeMessage } from '../../src/message.mjs';
import { jsonLines, writeRecord } from '../../src/ndjson.mjs';

const received = new Set([
  'user_im_message_receive_at', 'user_im_message_receive_o2o', 'user_im_message_receive_user',
  'user_im_message_receive_group', 'user_im_message_receive_o2o_all', 'user_im_message_receive_group_all',
]);

async function main() {
  const { values } = parseArgs({ options: { profile: { type: 'string' } } });
  const profile = values.profile;
  if (!profile?.trim() || profile.includes(',')) throw new Error('Pass the single --profile used by the DWS listener');
  let code = 0;
  for await (const record of jsonLines(process.stdin)) {
    let message;
    try {
      if (record.error) throw new Error(record.error);
      const event = record.value;
      if (typeof event?.type !== 'string') throw new TypeError('Expected a flattened DWS event type');
      if (!received.has(event.type)) continue;
      message = normalizeMessage({
        version: 1, provider: 'dingtalk', account_id: profile, channel_id: event.conversation_id,
        message_id: event.message_id, sender_id: event.sender_open_dingtalk_id, sender: event.sender,
        text: event.content ?? '', timestamp_ms: event.event_time ?? event.timestamp,
        reply_to_id: event.quoted_message?.message_id,
      });
    } catch (error) {
      console.error('DWS line ' + record.line + ': ' + error.message);
      code = 1;
      continue;
    }
    await writeRecord(process.stdout, message);
  }
  return code;
}

try { process.exitCode = await main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
