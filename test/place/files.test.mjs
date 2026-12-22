// place/files.mjs: what a command names is read only when it is a regular file of a sane size.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRegular } from '../../place/files.mjs';

const temp = (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ci-kit-place-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const place = (name) => JSON.stringify(new URL(`../../place/${name}`, import.meta.url).href);
// in a process of its own, since what this guards against cannot be timed out from within
const ask = (script) => spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000 });

test('a regular file up to the cap, and nothing else', (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, 'a'), 'héllo');
  symlinkSync(join(dir, 'a'), join(dir, 'link'));
  assert.equal(readRegular(join(dir, 'a')), 'héllo');
  assert.equal(readRegular(join(dir, 'link')), 'héllo');
  assert.equal(readRegular(join(dir, 'a'), 6), 'héllo');
  assert.equal(readRegular(join(dir, 'a'), 5), null);
  for (const path of [dir, join(dir, 'none'), '/dev/zero', '/dev/null']) assert.equal(readRegular(path), null, path);
});

test('a FIFO named as a script, a package.json or a repo\'s file neither blocks nor loses its writer', async (t) => {
  const dir = temp(t);
  mkdirSync(join(dir, '.github'));
  mkdirSync(join(dir, '.git'));
  const fifos = ['x.sh', 'package.json', '.github/ci-kit.yml', '.github/ci-kit-placement.yml', '.git/config'].map((path) => join(dir, path));
  execFileSync('mkfifo', fifos);
  // a writer waits on the script, as `producer >x.sh & bash x.sh` has it
  const writer = spawn('/bin/bash', ['-c', `echo tsc >"${fifos[0]}"`], { stdio: 'ignore' });
  t.after(() => writer.kill('SIGKILL'));
  let gone = false;
  writer.on('exit', () => (gone = true));
  await new Promise((done) => setTimeout(done, 300));
  const r = ask(`
    import { classify } from ${place('classify.mjs')};
    import { findRepo, repoTools, repoWords } from ${place('repo.mjs')};
    const cwd = ${JSON.stringify(dir)};
    console.log(JSON.stringify([classify('bash x.sh; npm test; bash /dev/zero', { cwd }), findRepo(cwd).top === cwd, repoTools(cwd).remote, repoWords(cwd).offers]));`);
  assert.deepEqual([r.signal, r.stdout.trim()], [null, '[[],true,[],{}]']);
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(gone, false);
});
