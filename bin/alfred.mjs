#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { readConfig } from '../src/config.mjs';
import { openInbox } from '../src/inbox.mjs';
import { jsonLines, writeRecord } from '../src/ndjson.mjs';
import { peerCli, peerHelp } from '../src/peer-cli.mjs';

const help = [
  'alfred --version                              Print the installed version',
  'alfred inject --config FILE [--db FILE]       Read v1 messages as NDJSON on stdin',
  'alfred pump --config FILE [--target NAME] [--limit N] [--db FILE]',
  'alfred status [--db FILE]                     Show counts and unresolved IDs',
  'alfred resolve ID delivered|retry [--db FILE] Reconcile a delivery',
  peerHelp,
  'The default database is $XDG_STATE_HOME/alfred/inbox.sqlite (or ~/.local/state/alfred/inbox.sqlite).',
].join('\n');

async function inject(inbox) {
  let code = 0;
  for await (const record of jsonLines(process.stdin)) {
    let error = record.error;
    let receipt;
    if (!error) {
      try { receipt = inbox.inject(record.value); }
      catch (problem) {
        if (!(problem instanceof TypeError)) throw problem;
        error = problem.message;
      }
    }
    if (error) {
      code = 1;
      console.error('Line ' + record.line + ': ' + error);
    } else {
      await writeRecord(process.stdout, { line: record.line, ...receipt });
    }
  }
  return code;
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    config: { type: 'string' }, db: { type: 'string' }, target: { type: 'string' }, limit: { type: 'string' }, scope: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' },
  } });
  if (values.version) {
    console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    return 0;
  }
  if (values.help || !positionals.length) { console.log(help); return 0; }
  const [command, id, action] = positionals;
  if (command === 'peer' || command === 'worker') return peerCli(positionals, values);
  if (values.scope !== undefined) throw new Error(help);
  if (!['inject', 'pump', 'status', 'resolve'].includes(command)
      || positionals.length !== (command === 'resolve' ? 3 : 1)) throw new Error(help);
  if (command !== 'pump' && (values.target !== undefined || values.limit !== undefined)) throw new Error(help);
  let config;
  if (command === 'inject' || command === 'pump') {
    if (!values.config) throw new Error('Provide --config FILE');
    config = readConfig(values.config);
  }
  const state = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  const inbox = openInbox(values.db ?? join(state, 'alfred', 'inbox.sqlite'), config?.routes);
  try {
    if (command === 'inject') return await inject(inbox);
    if (command === 'pump') {
      if (values.target !== undefined && !config.handlers.has(values.target)) throw new Error('Unknown target');
      const limit = Number(values.limit ?? '100');
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Expected a positive --limit');
      let code = 0;
      for (const [target, handle] of config.handlers) {
        if (values.target !== undefined && values.target !== target) continue;
        const report = await inbox.pump(target, handle, limit);
        await writeRecord(process.stdout, { target, ...report });
        if (report.blocked) code = 1;
      }
      return code;
    }
    const result = command === 'status' ? inbox.status() : inbox.resolve(Number(id), action);
    await writeRecord(process.stdout, result);
    return 0;
  } finally {
    inbox.close();
  }
}

try { process.exitCode = await main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
