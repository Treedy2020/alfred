import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// Run from the npm project being released. Its archive must contain all runtime dependencies.
const project = JSON.parse(readFileSync('package.json', 'utf8'));
const bins = Object.entries(project.bin ?? {});
if (bins.length !== 1 || !/^[a-z][a-z0-9-]*$/.test(bins[0][0]) || !/^\d+\.\d+\.\d+$/.test(project.version)) {
  throw new Error('Expected one named CLI and a numeric release version');
}
const [cli, bin] = bins[0];
const entry = bin.replace(/^\.\//, '');
if (!/^bin\/[\w-]+\.mjs$/.test(entry)) throw new Error('Expected a CLI entry under bin/');
const dest = resolve(process.argv[2] ?? 'dist/install.sh');
const tmp = mkdtempSync(join(tmpdir(), 'cli-pack-'));
mkdirSync(dirname(dest), { recursive: true });
const stage = mkdtempSync(join(dirname(dest), '.installer-'));
try {
  const [info] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', tmp], { encoding: 'utf8' }));
  const missing = Object.keys(project.dependencies ?? {}).filter(dep => !info.bundled?.includes(dep));
  if (missing.length) throw new Error('Missing bundled dependencies: ' + missing.join(', '));
  const archive = readFileSync(join(tmp, info.filename));
  const fields = {
    CLI: cli, VERSION: project.version, ENTRY: entry, PREFIX_VAR: cli.toUpperCase().replaceAll('-', '_') + '_INSTALL_PREFIX',
    DIGEST: createHash('sha256').update(archive).digest('hex'),
    ACTIVATE: readFileSync(new URL('./activate.cjs', import.meta.url), 'utf8').trimEnd(),
    PAYLOAD: archive.toString('base64').match(/.{1,76}/g).join('\n'),
  };
  const template = readFileSync(new URL('./install.sh.in', import.meta.url), 'utf8');
  const script = template.replace(/@@(\w+)@@/g, (_, name) => {
    if (!Object.hasOwn(fields, name)) throw new Error('Unknown installer field: ' + name);
    return fields[name];
  });
  writeFileSync(join(stage, 'install.sh'), script, { mode: 0o755 });
  renameSync(join(stage, 'install.sh'), dest);
  console.log(dest);
} finally {
  rmSync(stage, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
}
