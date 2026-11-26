import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { jsonLines } from '../src/ndjson.mjs';

const file = relative => fileURLToPath(new URL(relative, import.meta.url));
const cli = file('../bin/alfred.mjs');
const sample = file('../examples/dws/events.ndjson');
const source = file('../examples/dws/source.mjs');
const review = file('../examples/dws/review.mjs');

function run(args, input, code = 0) {
  const child = spawnSync(process.execPath, args, { input, encoding: 'utf8', timeout: 10000 });
  assert.ifError(child.error);
  assert.equal(child.status, code, child.stderr);
  return child;
}

test('DWS fixture through source, CLI, SQLite and acknowledging handler; replay has no side effect', () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-cli-'));
  try {
    const spec = JSON.parse(readFileSync(file('../examples/dws/config.json')));
    const drafts = join(root, 'drafts');
    spec.targets.review.argv = [process.execPath, review, drafts];
    const config = join(root, 'routes.json');
    writeFileSync(config, JSON.stringify(spec));
    const db = join(root, 'inbox.sqlite');
    const flags = ['--config', config, '--db', db];
    const lines = readFileSync(sample, 'utf8').trim().split('\n');
    const sameMessage = { ...JSON.parse(lines[0]), type: 'user_im_message_receive_at', event_id: 'another-event' };
    const feed = [lines[0], JSON.stringify(sameMessage), '{"type":"user_im_message_read_group"}', lines[1]].join('\n');
    const normalized = run([source, '--profile', 'demo-org:demo-user'], feed).stdout;
    const receipts = run([cli, 'inject', ...flags], normalized).stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(receipts.map(row => [row.queued, row.duplicates]), [[1, 0], [0, 1], [1, 0]]);
    assert.equal(JSON.parse(run([cli, 'pump', ...flags]).stdout).delivered, 2);
    const records = readdirSync(drafts).map(name => JSON.parse(readFileSync(join(drafts, name)))).sort((a, b) =>
      a.message.message_id.localeCompare(b.message.message_id));
    assert.equal(records.length, 2);
    assert.equal(records[1].message.reply_to_id, 'demo-msg-1');
    const preview = records[1].preview_argv;
    assert.equal(preview[preview.indexOf('--profile') + 1], 'demo-org:demo-user');
    assert.equal(preview[preview.indexOf('--message-id') + 1], 'demo-msg-2');
    assert.ok(preview.includes('--dry-run'));
    assert.doesNotMatch(normalized, /subscribe_id|event_id/);
    run([cli, 'inject', ...flags], normalized);
    assert.equal(JSON.parse(run([cli, 'pump', ...flags]).stdout).delivered, 0);
    assert.deepEqual(JSON.parse(run([cli, 'status', '--db', db]).stdout).counts, { delivered: 2 });

    const failed = run([cli, 'inject', ...flags], 'bad private content\n' + normalized, 1);
    assert.doesNotMatch(failed.stderr, /private content/);
    assert.equal(failed.stdout.trim().split('\n').length, 3);
    const partial = run([source, '--profile', 'demo-org:demo-user'], '{"type":"user_im_message_receive_group"}\n' + lines[0], 1);
    assert.equal(JSON.parse(partial.stdout).message_id, 'demo-msg-1');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('NDJSON keeps UTF-8 across chunks and resumes on the record after an oversized line', async () => {
  const emoji = Buffer.from('{"text":"🌱"}\r\n');
  const source = Readable.from([emoji.subarray(0, 10), emoji.subarray(10), Buffer.alloc(1024 * 1024 + 1, 97), Buffer.from('\n\n42')]);
  const rows = [];
  for await (const row of jsonLines(source)) rows.push(row);
  assert.deepEqual(rows, [
    { line: 1, value: { text: '🌱' } }, { line: 2, error: 'Record exceeds 1 MiB' }, { line: 4, value: 42 },
  ]);
});
