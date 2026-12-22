// place/repo.mjs: a repo's name and what it offers for each kind of job; place/store.mjs: settings and the lock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findRepo, offersFor, repoTools, repoWords } from '../../place/repo.mjs';
import { enforces, openStore, readSettings } from '../../place/store.mjs';

const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });
const temp = (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ci-kit-place-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const repo = (t, files = {}) => {
  const dir = temp(t);
  mkdirSync(join(dir, '.github'));
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
  return dir;
};

test('the repo of a directory, of a subdirectory and of a linked worktree', (t) => {
  const dir = join(temp(t), 'main');
  execFileSync('git', ['init', '-q', dir]);
  assert.deepEqual(findRepo(dir), { top: dir, name: 'main' });
  git(dir, 'remote', 'add', 'origin', 'git@github.com:owner/thing.git');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'x');
  git(dir, 'worktree', 'add', '-q', join(dir, '..', 'wt'));
  mkdirSync(join(dir, 'a'));
  assert.deepEqual(findRepo(join(dir, 'a')), { top: dir, name: 'owner/thing' });
  assert.deepEqual(findRepo(join(dir, '..', 'wt')), { top: join(dir, '..', 'wt'), name: 'owner/thing' });
  assert.equal(findRepo('/'), null);
});

const GATES = `version: 1
gates:
  - { name: static, lane: pool, run: "pnpm typecheck && pnpm lint" }
  - { name: unit-a, lane: pool, run: "npx vitest run --shard 1/2" }
  - { name: unit-b, run: "npx vitest run --shard 2/2" }
  - { name: app, lane: mac, run: "npx electron-builder" }
  - { name: app-hosted, lane: hosted-macos, run: "npx electron-builder" }
`;
const PACKAGE = JSON.stringify({ scripts: { typecheck: 'tsc -p .', lint: 'eslint .' } });

test('gates are read for the kinds of job they run, and named together', (t) => {
  const words = repoWords(repo(t, { '.github/ci-kit.yml': GATES, 'package.json': PACKAGE }));
  assert.deepEqual(words.offers, {
    typecheck: { linux: 'ci-gate --gates static' },
    lint: { linux: 'ci-gate --gates static' },
    unit: { linux: 'ci-gate --gates unit-a,unit-b' },
    app: { mini: 'ci-gate --gates app', 'hosted-mac': 'ci-gate --gates app-hosted' },
  });
  assert.deepEqual(offersFor(words, 'unit-file'), words.offers.unit);
  assert.deepEqual(offersFor(words, 'render'), {});
});

test('a gate of single files serves no kind, and many gates of a kind are a choice', (t) => {
  const gate = (name, run) => `  - { name: ${name}, run: "${run}" }\n`;
  const gates = `version: 1\ngates:\n${gate('one', 'vitest run a.test.ts')}${['a', 'b', 'c', 'd'].map((n) => gate(n, `cargo test -p ${n}`)).join('')}`;
  assert.deepEqual(repoWords(repo(t, { '.github/ci-kit.yml': gates })).offers, { rust: { linux: 'ci-gate --gates <one of a, b, c, d>' } });
});

test('the repo\'s own file: its commands replace a kind\'s gates, and its figures the seeds', (t) => {
  const own = `version: 1
aliases: { tools/ts: tsc }
remote: [tools/remote]
jobs:
  typecheck: { linux: "scripts/gate.sh . --gates static", peak_mb: 5200 }
  render: { seconds: 20 }
  lint: { linux: "two\\nlines", mini: 3 }
`;
  const dir = repo(t, { '.github/ci-kit.yml': GATES, 'package.json': PACKAGE, '.github/ci-kit-placement.yml': own });
  const words = repoWords(dir);
  assert.deepEqual(words.offers.typecheck, { linux: 'scripts/gate.sh . --gates static' });
  assert.deepEqual(words.offers.lint, { linux: 'ci-gate --gates static' });
  assert.deepEqual(words.estimates, { typecheck: { peak_mb: 5200 }, render: { seconds: 20 } });
  assert.deepEqual(repoTools(dir), { aliases: { 'tools/ts': 'tsc' }, remote: ['tools/remote'] });
});

test('no files, or files that cannot be read, offer nothing', (t) => {
  assert.deepEqual(repoWords(null).offers, {});
  assert.deepEqual(repoTools(null), { aliases: {}, remote: [] });
  assert.deepEqual(repoWords(repo(t)).offers, {});
  assert.deepEqual(repoWords(repo(t, { '.github/ci-kit.yml': 'a: [', '.github/ci-kit-placement.yml': '- x' })).offers, {});
});

test('settings: observe unless told otherwise, enforce everywhere or in the repos named', (t) => {
  const path = join(temp(t), 'placement');
  assert.deepEqual(readSettings(path), { mode: 'observe', repos: [], mini: null });
  writeFileSync(path, 'mode enforce o/a o/b\nmini some-host\n# x\n');
  const settings = readSettings(path);
  assert.deepEqual(settings, { mode: 'enforce', repos: ['o/a', 'o/b'], mini: 'some-host' });
  assert.deepEqual([enforces(settings, 'o/a'), enforces(settings, 'o/c'), enforces({ mode: 'enforce', repos: [] }, null)], [true, false, true]);
  writeFileSync(path, 'mode loud\nmini -oProxyCommand=x\n');
  assert.deepEqual(readSettings(path), { mode: 'observe', repos: [], mini: null });
});

test('a remote that carries a token gives a name without it', (t) => {
  const dir = join(temp(t), 'here');
  execFileSync('git', ['init', '-q', dir]);
  for (const [url, name] of [['https://u:s3cret@host.example/o/r.git', 'o/r'], ['https://s3cret@host.example/r.git', 'here'], ['ssh://git@host.example:22/o/r', 'o/r']]) {
    git(dir, 'config', 'remote.origin.url', url);
    assert.equal(findRepo(dir).name, name, url);
  }
});

test('one decision at a time, and no answer rather than a second one beside it', async (t) => {
  const store = openStore(temp(t));
  const order = [];
  const slow = store.locked(async () => {
    order.push('a');
    await assert.rejects(store.locked(() => order.push('never'), { patience: 40 }), { code: 'EBUSY' });
    order.push('b');
  });
  await store.locked(() => order.push('c'));
  await slow;
  assert.deepEqual(order, ['a', 'b', 'c']);
  await assert.rejects(store.locked(() => { throw new Error('x'); }), /x/);
  assert.equal(await store.locked(() => 'free again'), 'free again');
});
