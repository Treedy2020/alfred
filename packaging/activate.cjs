// Executed by the installer with its verified Node runtime.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const [prefix, cli, version, id, stage] = process.argv.slice(2);
const store = path.join(prefix, 'share', cli);
const bin = path.join(prefix, 'bin', cli);
const releases = path.join(store, 'releases');
const installed = path.join(releases, id);
const active = path.join(store, 'current');
const link = '../share/' + cli + '/current/run';
function checkLink(file, accepts) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isSymbolicLink() || !accepts(fs.readlinkSync(file)))) {
    throw new Error('An existing installation owns ' + file + '. Choose a different install prefix.');
  }
  return Boolean(stat);
}
function checkVersion(run) {
  const result = execFileSync(run, ['--version'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  if (result.trim() !== version) throw new Error('Unexpected executable version at ' + run);
}
try {
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.mkdirSync(releases, { recursive: true });
  checkLink(bin, value => value === link);
  checkLink(active, value => /^releases\/[a-zA-Z0-9.-]+$/.test(value));
  const staged = path.join(stage, 'release');
  checkVersion(path.join(staged, 'run'));
  try {
    fs.renameSync(staged, installed);
  } catch (error) {
    if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    checkVersion(path.join(installed, 'run'));
  }
  const next = path.join(stage, 'next');
  fs.symlinkSync('releases/' + id, next);
  if (!checkLink(bin, value => value === link)) {
    try { fs.symlinkSync(link, bin); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      checkLink(bin, value => value === link);
    }
  }
  fs.renameSync(next, active);
  console.log('Installed ' + cli + ' ' + version + ' at ' + bin);
  if (!(process.env.PATH || '').split(path.delimiter).includes(path.dirname(bin))) {
    console.log('Add ' + path.dirname(bin) + ' to PATH to run ' + cli + ' by name.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
