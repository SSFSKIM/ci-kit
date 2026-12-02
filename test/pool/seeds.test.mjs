// A repository's seed (pool/bake/seeds.mjs) and the job-started hook that lends it to a workspace
// (pool/image/job-started.sh), against real git: an empty workspace and a seeded one go through actions/checkout v7's
// own commands (src/git-directory-helper.ts, src/git-source-provider.ts) and must end alike, the seeded one having
// received only what changed since the seed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bakeSeeds } from '../../pool/bake/seeds.mjs';
import { selectSeed } from '../../pool/vm/container.mjs';
import { jobRunArgs } from '../../pool/vm/run.mjs';
import { CACHE, SEEDS, SEED_MOUNT } from '../../pool/agent/docker.mjs';

const HOOK = new URL('../../pool/image/job-started.sh', import.meta.url).pathname;
const REPO = 'Owner/Repo.js';
const SLUG = 'owner-repo-js'; // repoSlug
const quiet = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', LC_ALL: 'C' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...quiet } }).trim();

// What job-images.mjs's command does, with chown recorded rather than run (the test is not root).
function execFor(calls) {
  return (bin, args, { env = {}, capture = false } = {}) => new Promise((resolve, reject) => {
    calls.push({ bin, args, env });
    if (bin === 'chown') return resolve('');
    const child = spawn(bin, args, { env: { ...process.env, ...quiet, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(capture ? out.trim() : '') : reject(new Error(`${bin} exited ${code}`)));
  });
}

// GitHub stands in as a directory of bare repositories, `<base>/Owner/Repo.js`: a main branch, a feature branch, a tag.
async function world(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ci-kit-seeds-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = join(dir, 'github');
  const upstream = join(base, REPO);
  const author = join(dir, 'author');
  await mkdir(upstream, { recursive: true });
  git(upstream, 'init', '--quiet', '--bare');
  git(dir, 'init', '--quiet', '-b', 'main', author);
  git(author, 'remote', 'add', 'origin', upstream);
  const commit = async (files, message) => {
    for (const [name, body] of Object.entries(files)) {
      await mkdir(join(author, name, '..'), { recursive: true });
      await writeFile(join(author, name), body);
    }
    git(author, 'add', '-A');
    git(author, 'commit', '--quiet', '-m', message);
    return git(author, 'rev-parse', 'HEAD');
  };
  // Incompressible bytes, so that a whole fetch and a delta are told apart.
  for (let i = 0; i < 20; i++) await commit({ [`data/${i}.bin`]: randomBytes(32 * 1024) }, `data ${i}`);
  git(author, 'tag', 'v1');
  git(author, 'push', '--quiet', 'origin', 'main', 'v1');
  git(author, 'switch', '--quiet', '-c', 'feature');
  await commit({ 'feature.txt': 'feature\n' }, 'feature');
  git(author, 'push', '--quiet', 'origin', 'feature');
  git(author, 'switch', '--quiet', 'main');
  return { dir, base, upstream, author, commit };
}

const hookEnv = (work, seed, base) => ({ PATH: process.env.PATH, HOME: process.env.HOME, ...quiet, GITHUB_REPOSITORY: REPO,
  GITHUB_WORKSPACE: work, GITHUB_SERVER_URL: `file://${base}`, ...(seed ? { CI_KIT_SEED: seed } : {}) });
const runHook = (env) => execFileSync('bash', ['-e', HOOK], { env, encoding: 'utf8' });

// actions/checkout v7 on a workspace: an existing repository is kept only with a .git and the expected origin, then
// detached, its branches deleted, cleaned and reset, and emptied and initialized again if any of that fails; a
// workspace without one is emptied and initialized. Then its fetch and checkout.
function checkout(work, base, { sha, branch, depth }) {
  const url = `file://${base}/${REPO}`;
  let keep = existsSync(join(work, '.git'));
  if (keep) {
    try {
      if (git(work, 'config', '--local', '--get', 'remote.origin.url') !== url) throw new Error('another origin');
      for (const b of git(work, 'rev-parse', '--symbolic-full-name', '--branches').split('\n').filter(Boolean)) git(work, 'branch', '--delete', '--force', b.replace('refs/heads/', ''));
      git(work, 'clean', '-ffdx');
      git(work, 'reset', '--hard', 'HEAD');
    } catch { keep = false; }
  }
  if (!keep) {
    execFileSync('rm', ['-rf', work]);
    execFileSync('mkdir', ['-p', work]);
    git(work, 'init', '--quiet', work);
    git(work, 'remote', 'add', 'origin', url);
  }
  git(work, 'config', '--local', 'gc.auto', '0');
  const args = ['-c', 'protocol.version=2', 'fetch', '--no-tags', '--prune', '--no-recurse-submodules'];
  if (depth > 0) args.push(`--depth=${depth}`, 'origin', `+${sha}:refs/remotes/origin/${branch}`);
  else args.push('origin', '+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*');
  git(work, ...args);
  git(work, 'checkout', '--quiet', '--force', '-B', branch, `refs/remotes/origin/${branch}`);
}

// What a job can see of its checkout, and the objects its own store holds (not borrowed from the seed).
const state = (work) => ({
  refs: git(work, 'for-each-ref', '--format=%(refname) %(objectname)'),
  head: git(work, 'symbolic-ref', 'HEAD') + ' ' + git(work, 'rev-parse', 'HEAD'),
  config: git(work, 'config', '--local', '--list'),
  shallow: existsSync(join(work, '.git/shallow')) ? readFileSync(join(work, '.git/shallow'), 'utf8') : '',
  index: git(work, 'ls-files', '--stage'),
  status: git(work, 'status', '--porcelain', '--ignored'),
  log: git(work, 'log', '--format=%H'),
  files: readdirSync(work, { recursive: true }).filter((n) => !n.startsWith('.git')).sort().join('\n'),
});
const ownObjects = (work) => Number(/in-pack: (\d+)/.exec(git(work, 'count-objects', '-v'))[1]) + Number(/^count: (\d+)/m.exec(git(work, 'count-objects', '-v'))[1]);

// A bake of the world's repository as main stands now, as a builder 10 minutes up would make it; returns its seed.
async function bake(w, { manifest, exec = execFor([]), log = () => {}, auth = () => ({}), uptimeSeconds = () => 600 } = {}) {
  manifest ??= { repos: { [REPO]: { revision: git(w.upstream, 'rev-parse', 'main'), setup_hash: 'a'.repeat(16) } } };
  const seeds = join(w.dir, 'seeds');
  const results = await bakeSeeds({ manifest, seeds, origin: `file://${w.base}`, exec, log, auth, uptimeSeconds });
  return { seeds, seed: join(seeds, `${SLUG}.git`), results };
}

test('a bake seeds each repository bare, with every branch and tag, HEAD at its revision, its name, and no credential', async (t) => {
  const w = await world(t);
  const revision = git(w.upstream, 'rev-parse', 'main');
  const calls = [], logs = [];
  const { seeds, seed, results } = await bake(w, { exec: execFor(calls), log: (m) => logs.push(m),
    auth: (repo) => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `secret-for-${repo}` }) });
  assert.equal(git(seed, 'rev-parse', '--is-bare-repository'), 'true');
  assert.equal(git(seed, 'rev-parse', 'HEAD'), revision);
  assert.throws(() => git(seed, 'symbolic-ref', 'HEAD')); // detached
  assert.deepEqual(git(seed, 'for-each-ref', '--format=%(refname)').split('\n'), ['refs/remotes/origin/feature', 'refs/remotes/origin/main', 'refs/tags/v1']);
  assert.ok(git(seed, 'config', '--local', '--name-only', '--list').split('\n').every((key) => key.startsWith('core.')));
  assert.equal(await readFile(join(seed, 'ci-kit-repo'), 'utf8'), `${REPO}\n`);
  const fetch = calls.find((c) => c.args.includes('fetch'));
  assert.equal(fetch.env.GIT_CONFIG_VALUE_0, `secret-for-${REPO}`);
  assert.ok(!fetch.args.some((a) => a.includes('secret')));
  for (const name of await readdir(seed, { recursive: true })) {
    if (!statSync(join(seed, name)).isDirectory()) assert.ok(!(await readFile(join(seed, name))).includes('secret'), name);
  }
  assert.ok(results[REPO].ok && results[REPO].bytes > 20 * 32 * 1024);
  assert.deepEqual(calls.at(-1), { bin: 'chown', args: ['-R', '1001:1001', seeds], env: {} });
  assert.match(logs[0], new RegExp(`^ci-kit bake: ${REPO} seed at ${revision.slice(0, 12)}: \\d+ bytes$`));
});

test('a seed that cannot be made, or made in the builder\'s time, is removed and reported, and the bake goes on', async (t) => {
  const w = await world(t);
  const logs = [];
  const { seeds, results } = await bake(w, { log: (m) => logs.push(m), manifest: { repos: {
    'Owner/Gone': { revision: 'b'.repeat(40), setup_hash: 'a'.repeat(16) }, // no such repository
    [REPO]: { revision: 'c'.repeat(40), setup_hash: 'a'.repeat(16) }, // a revision the fetch did not bring
  } } });
  assert.deepEqual(await readdir(seeds), []);
  assert.deepEqual(results, { 'Owner/Gone': { ok: false }, [REPO]: { ok: false } });
  assert.equal(logs.filter((l) => /seed FAILED \(best effort; its jobs check out without one\): git exited/.test(l)).length, 2);
  // A builder already 25 minutes up fetches nothing.
  const calls = [];
  const late = await bake(w, { exec: execFor(calls), uptimeSeconds: () => 25 * 60 });
  assert.deepEqual(late.results, { [REPO]: { ok: false } });
  assert.ok(!calls.some((c) => c.args.includes('fetch')));
});

for (const depth of [1, 0]) {
  test(`a seeded workspace's checkout at depth ${depth} ends as an empty workspace's does, having fetched only what changed`, async (t) => {
    const w = await world(t);
    const { seed } = await bake(w);
    // After the bake: main moves on, a branch is born, the feature branch is deleted.
    const sha = await w.commit({ 'data/0.bin': 'changed\n', 'new.txt': 'new\n' }, 'after the bake');
    git(w.author, 'push', '--quiet', 'origin', 'main', 'main:later', ':feature');

    const seeded = join(w.dir, 'seeded', 'Repo.js', 'Repo.js'), empty = join(w.dir, 'empty', 'Repo.js', 'Repo.js');
    for (const work of [seeded, empty]) await mkdir(work, { recursive: true });
    assert.match(runHook(hookEnv(seeded, seed, w.base)), /\nci-kit pool: workspace seeded from the image at [0-9a-f]{12} \(\d{4}-\d\d-\d\d\); checkout fetches what changed since\n$/);
    assert.doesNotMatch(runHook(hookEnv(empty, null, w.base)), /seeded/);
    assert.deepEqual(await readdir(seeded), ['.git']);
    assert.deepEqual(git(seeded, 'for-each-ref'), ''); // none of the seed's refs

    checkout(seeded, w.base, { sha, branch: 'main', depth });
    checkout(empty, w.base, { sha, branch: 'main', depth });
    const [a, b] = [state(seeded), state(empty)];
    for (const key of Object.keys(a)) assert.equal(a[key], b[key], key);
    assert.equal(await readFile(join(seeded, 'data/0.bin'), 'utf8'), 'changed\n');
    assert.ok(ownObjects(seeded) < 10, `the seeded checkout received ${ownObjects(seeded)} objects`);
    assert.ok(ownObjects(empty) > 20, `the empty workspace's checkout received ${ownObjects(empty)} objects`);
  });
}

test('the hook leaves the workspace as it found it without a seed or when it is not empty', async (t) => {
  const w = await world(t);
  const work = join(w.dir, 'work');
  await mkdir(work);
  for (const seed of [null, join(w.dir, 'no-seed.git')]) {
    assert.match(runHook(hookEnv(work, seed, w.base)), /^ci-kit pool: runner .*\n$/);
    assert.deepEqual(await readdir(work), []);
  }
  const { seed } = await bake(w);
  await writeFile(join(work, 'left-over'), '');
  assert.doesNotMatch(runHook(hookEnv(work, seed, w.base)), /seeded/);
  assert.deepEqual(await readdir(work), ['left-over']);
});

test('a seed missing objects costs the job its seed, never its checkout', async (t) => {
  const w = await world(t);
  const { seed } = await bake(w);
  const revision = git(w.upstream, 'rev-parse', 'main');
  // Gone: the seed holds its HEAD commit and nothing else, so the hook seeds the workspace but its tree is missing.
  const body = execFileSync('git', ['-C', seed, 'cat-file', 'commit', 'HEAD']);
  await rm(join(seed, 'objects'), { recursive: true, force: true });
  await mkdir(join(seed, 'objects', 'pack'), { recursive: true });
  assert.equal(execFileSync('git', ['-C', seed, 'hash-object', '-w', '-t', 'commit', '--stdin'], { input: body, encoding: 'utf8' }).trim(), revision);
  const seeded = join(w.dir, 'seeded'), empty = join(w.dir, 'empty');
  for (const work of [seeded, empty]) await mkdir(work);
  assert.match(runHook(hookEnv(seeded, seed, w.base)), /seeded/);
  // checkout's reset fails on the missing tree, and it starts the repository again, as in an empty workspace.
  checkout(seeded, w.base, { sha: revision, branch: 'main', depth: 1 });
  checkout(empty, w.base, { sha: revision, branch: 'main', depth: 1 });
  assert.ok(!existsSync(join(seeded, '.git/objects/info/alternates')));
  const [a, b] = [state(seeded), state(empty)];
  for (const key of Object.keys(a)) assert.equal(a[key], b[key], key);
});

test('a job container is given its own repository\'s seed alone, read-only, and none whose name differs', async (t) => {
  const w = await world(t);
  const { seeds, seed } = await bake(w);
  const logs = [];
  const select = (repo) => selectSeed(repo, { seeds, log: (m) => logs.push(m) });
  assert.equal(await select(REPO), seed);
  assert.equal(await select(REPO.toUpperCase()), seed); // GitHub's names are case-insensitive, as the job image's label
  assert.equal(await select('Owner/Repo-js'), null); // the same slug, another repository
  assert.equal(await select('Owner/Other'), null);
  assert.equal(await select(undefined), null); // a launcher that names no repository
  assert.deepEqual(logs, [`seed ${seed}`, `seed ${seed}`, `seed: none (${seed} is another repository's)`, 'seed: none in the image']);
  const args = jobRunArgs({ name: 'n', cpus: 2, seed }).join(' ');
  assert.match(args, new RegExp(` -v ${seed}:${SEED_MOUNT}:ro -e CI_KIT_SEED=${SEED_MOUNT} `));
  assert.doesNotMatch(jobRunArgs({ name: 'n', cpus: 2 }).join(' '), /seed/i);
  assert.ok(!SEED_MOUNT.startsWith(`${CACHE}/`) && !SEEDS.startsWith(`${CACHE}/`), 'no seed under the cache every job mounts');
});
