// The planner as gates.yml runs it: a process reading its inputs from the environment, in the caller's checkout.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLAN = join(dirname(fileURLToPath(import.meta.url)), '..', 'plan', 'plan.mjs');
let repo;
let base;
let head;

const CONFIG = `version: 1
gates:
  - name: unit
    run: npm test
    paths: ["src/**"]
  - name: lib
    run: npm run lib
    paths: ["lib/**"]
  - name: docs
    run: npm run docs
    paths: ["docs/**"]
`;

function git(...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

before(() => {
  repo = mkdtempSync(join(tmpdir(), 'ci-kit-plan-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  mkdirSync(join(repo, '.github'));
  mkdirSync(join(repo, 'src'));
  mkdirSync(join(repo, 'docs'));
  writeFileSync(join(repo, '.github', 'ci-kit.yml'), CONFIG);
  writeFileSync(join(repo, 'src', 'a.js'), 'a\n');
  writeFileSync(join(repo, 'docs', 'old.md'), 'old\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  base = git('rev-parse', 'HEAD');
  // A rename (src/a.js → lib/a.js) and nothing under docs/.
  mkdirSync(join(repo, 'lib'));
  renameSync(join(repo, 'src', 'a.js'), join(repo, 'lib', 'a.js'));
  git('add', '-A');
  git('commit', '-qm', 'move');
  head = git('rev-parse', 'HEAD');
});

after(() => rmSync(repo, { recursive: true, force: true }));

function plan(env) {
  const r = spawnSync(process.execPath, [PLAN], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      CI_KIT_CONFIG: '.github/ci-kit.yml',
      CI_KIT_PRIVATE: 'false',
      CI_KIT_BASE: base,
      CI_KIT_HEAD: head,
      CI_KIT_BASE_REF: 'main',
      CI_KIT_GATES: '',
      CI_KIT_HEAD_MESSAGE: '',
      ...env,
    },
  });
  return { code: r.status, out: r.stdout, err: r.stderr, json: r.status === 0 ? JSON.parse(r.stdout) : null };
}

test('a PR selects by changed files, counting both paths of a rename', () => {
  const r = plan({ CI_KIT_EVENT: 'pr' });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.gates.map((g) => g.name), ['unit', 'lib']);
  assert.equal(r.json.note, '');
});

test('a ci ref honours the CI-Gates trailer over paths', () => {
  const r = plan({ CI_KIT_EVENT: 'ci-ref', CI_KIT_HEAD_MESSAGE: 'ci-gate 0123456789ab\n\nCI-Gates: docs\n' });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.gates.map((g) => g.name), ['docs']);
});

test('a dispatch with a gates input runs exactly those', () => {
  const r = plan({ CI_KIT_EVENT: 'dispatch', CI_KIT_BASE: '', CI_KIT_GATES: 'lib, docs' });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.gates.map((g) => g.name), ['lib', 'docs']);
});

test('a dispatch with no gates input runs every dispatch gate', () => {
  const r = plan({ CI_KIT_EVENT: 'dispatch', CI_KIT_BASE: '' });
  assert.deepEqual(r.json.gates.map((g) => g.name), ['unit', 'lib', 'docs']);
});

test('an empty selection is a success with a note', () => {
  const r = plan({ CI_KIT_EVENT: 'pr', CI_KIT_BASE: head });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json, { gates: [], selected: [], pool: false, pool_fallback: [], note: 'no gates selected', cache_write: false, apt_cache: '', apt_warm: [], apt_warm_images: [] });
});

test('an unknown trailer gate is a config error: exit 2, ci-kit: on stderr', () => {
  const r = plan({ CI_KIT_EVENT: 'ci-ref', CI_KIT_HEAD_MESSAGE: 'ci-gate x\n\nCI-Gates: nope\n' });
  assert.equal(r.code, 2);
  assert.equal(r.out, '');
  assert.match(r.err, /^ci-kit: unknown gate "nope" in CI-Gates/m);
});

test('A3 fixture: a pool gate on a public repo fails the plan with the exact message', () => {
  const dir = join(repo, 'pool-config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ci-kit.yml'), 'version: 1\ngates:\n  - {name: big, run: x, lane: pool}\n');
  const r = plan({ CI_KIT_EVENT: 'ci-ref', CI_KIT_CONFIG: 'pool-config/ci-kit.yml' });
  assert.equal(r.code, 2);
  assert.equal(r.err, 'ci-kit: lane "pool" is for private repos only (gate "big")\n');
});

test('the same config on a private repo plans a pool gate', () => {
  const r = plan({ CI_KIT_EVENT: 'ci-ref', CI_KIT_CONFIG: 'pool-config/ci-kit.yml', CI_KIT_PRIVATE: 'true' });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.pool, true);
  assert.deepEqual(r.json.gates[0].runs_on, ['self-hosted', 'ci-kit-pool', 'cpus-4']);
});

test('CI_KIT_POOL_FALLBACK=hosted plans the pool gate on the hosted runner and names it', () => {
  const r = plan({ CI_KIT_EVENT: 'ci-ref', CI_KIT_CONFIG: 'pool-config/ci-kit.yml', CI_KIT_PRIVATE: 'true', CI_KIT_POOL_FALLBACK: 'hosted' });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.pool, false);
  assert.deepEqual(r.json.pool_fallback, ['big']);
  assert.deepEqual(r.json.gates[0].runs_on, ['ubuntu-24.04']);
  assert.equal(r.json.gates[0].timeout, 60);
  // Empty is unset: a repository variable deleted, or never set, reads as empty.
  assert.equal(plan({ CI_KIT_EVENT: 'ci-ref', CI_KIT_CONFIG: 'pool-config/ci-kit.yml', CI_KIT_PRIVATE: 'true', CI_KIT_POOL_FALLBACK: '' }).json.pool, true);
});

// The default branch's run under the switch warms the package cache where the moved gates read it, ubuntu-24.04: on
// ubuntu-latest (26.04) a set written for the pool's release may not resolve, and its entry would go unread.
test('CI_KIT_POOL_FALLBACK=hosted warms the package cache on the moved gates\' image', () => {
  const dir = join(repo, 'pool-apt-config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ci-kit.yml'), 'version: 1\nsetup: {apt: [postgresql-16]}\ngates:\n  - {name: big, run: x, lane: pool}\n');
  const env = { CI_KIT_EVENT: 'schedule', CI_KIT_CONFIG: 'pool-apt-config/ci-kit.yml', CI_KIT_PRIVATE: 'true', CI_KIT_REF: 'refs/heads/main', CI_KIT_DEFAULT_BRANCH: 'main' };
  const on = plan({ ...env, CI_KIT_POOL_FALLBACK: 'hosted' });
  assert.equal(on.code, 0, on.err);
  assert.deepEqual([on.json.apt_warm, on.json.apt_warm_images], [['postgresql-16'], ['ubuntu-24.04']]);
  // Off the switch the pool's image carries the set, so there is nothing to warm.
  const off = plan(env);
  assert.equal(off.code, 0, off.err);
  assert.deepEqual([off.json.apt_warm, off.json.apt_warm_images], [[], []]);
});

test('a CI_KIT_POOL_FALLBACK other than hosted fails the plan', () => {
  const r = plan({ CI_KIT_EVENT: 'ci-ref', CI_KIT_CONFIG: 'pool-config/ci-kit.yml', CI_KIT_PRIVATE: 'true', CI_KIT_POOL_FALLBACK: 'Hosted' });
  assert.equal(r.code, 2);
  assert.equal(r.err, 'ci-kit: CI_KIT_POOL_FALLBACK must be hosted or unset, not "Hosted"\n');
});

test('a missing config file is reported', () => {
  const r = plan({ CI_KIT_EVENT: 'pr', CI_KIT_CONFIG: 'nope.yml' });
  assert.equal(r.code, 2);
  assert.match(r.err, /^ci-kit: no config at nope\.yml/);
});

test('an unknown event is refused', () => {
  const r = plan({ CI_KIT_EVENT: 'release' });
  assert.equal(r.code, 2);
  assert.match(r.err, /^ci-kit: CI_KIT_EVENT must be pr, ci-ref, dispatch, schedule or push, not "release"/);
});

test('a schedule seeds: every build_cache gate, no change basis needed, the cache written on the default branch', () => {
  const dir = join(repo, 'cache-config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ci-kit.yml'), `version: 1
gates:
  - {name: img, run: x, build_cache: gha, paths: ["img/**"]}
  - {name: unit, run: y}
`);
  const r = plan({
    CI_KIT_EVENT: 'schedule', CI_KIT_CONFIG: 'cache-config/ci-kit.yml', CI_KIT_BASE: '', CI_KIT_HEAD: '',
    CI_KIT_REF: 'refs/heads/main', CI_KIT_DEFAULT_BRANCH: 'main',
  });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.gates.map((g) => [g.name, g.build_cache]), [['img', 'gha']]);
  assert.equal(r.json.cache_write, true);
});

test('only a run on the default branch writes the build cache', () => {
  const on = (ref, defaultBranch) => plan({
    CI_KIT_EVENT: 'dispatch', CI_KIT_CONFIG: 'cache-config/ci-kit.yml', CI_KIT_BASE: '',
    CI_KIT_REF: ref, CI_KIT_DEFAULT_BRANCH: defaultBranch,
  }).json.cache_write;
  assert.equal(on('refs/heads/main', 'main'), true);
  assert.equal(on('refs/heads/ci/gate-0123abcd-456789', 'main'), false);
  assert.equal(on('refs/pull/7/merge', 'main'), false);
  assert.equal(on('refs/heads/main', ''), false);
  assert.equal(on('refs/heads/mainline', 'main'), false);
});

// head renames src/a.js to lib/a.js: a push touches lib/** and src/**, not docs/**.
test('a push to the default branch seeds the build_cache gates whose paths it changed, and writes the cache', () => {
  const dir = join(repo, 'push-config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ci-kit.yml'), `version: 1
gates:
  - {name: img-lib, run: x, build_cache: gha, paths: ["lib/**"], on: [dispatch]}
  - {name: img-docs, run: x, build_cache: gha, paths: ["docs/**"]}
  - {name: img-src, run: x, build_cache: gha, paths: ["src/**"]}
  - {name: unit, run: y, paths: ["lib/**"]}
`);
  const env = { CI_KIT_EVENT: 'push', CI_KIT_CONFIG: 'push-config/ci-kit.yml', CI_KIT_REF: 'refs/heads/main', CI_KIT_DEFAULT_BRANCH: 'main' };
  const r = plan(env);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.gates.map((g) => g.name), ['img-lib', 'img-src']);
  assert.equal(r.json.cache_write, true);
  // No base (a new branch or a force push): every build_cache gate, as on a schedule.
  const all = plan({ ...env, CI_KIT_BASE: '' });
  assert.equal(all.code, 0, all.err);
  assert.deepEqual(all.json.gates.map((g) => g.name), ['img-lib', 'img-docs', 'img-src']);
  // A push that changes nothing a cache gate watches plans nothing: the run is the plan and the verdict.
  const none = plan({ ...env, CI_KIT_BASE: head });
  assert.deepEqual(none.json, { gates: [], selected: [], pool: false, pool_fallback: [], note: 'no gates selected', cache_write: true, apt_cache: '', apt_warm: [], apt_warm_images: [] });
});

// head renames src/a.js to lib/a.js: a push touches lib/** and src/**, not docs/**.
test('the seeds plan the cache gates beside the build_cache gates', () => {
  const dir = join(repo, 'dir-cache-config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ci-kit.yml'), `version: 1
gates:
  - {name: gpu, run: x, timeout: 20, cache: {key: "grep -m1 'model name' /proc/cpuinfo"}, paths: ["lib/**"], on: [pr]}
  - {name: gpu-docs, run: x, cache: {key: uname -m}, paths: ["docs/**"]}
  - {name: img, run: x, build_cache: gha, paths: ["src/**"]}
  - {name: unit, run: y, paths: ["lib/**"]}
`);
  const env = { CI_KIT_CONFIG: 'dir-cache-config/ci-kit.yml', CI_KIT_REF: 'refs/heads/main', CI_KIT_DEFAULT_BRANCH: 'main' };
  const schedule = plan({ ...env, CI_KIT_EVENT: 'schedule', CI_KIT_BASE: '', CI_KIT_HEAD: '' });
  assert.equal(schedule.code, 0, schedule.err);
  assert.deepEqual(schedule.json.gates.map((g) => g.name), ['gpu', 'gpu-docs', 'img']);
  const push = plan({ ...env, CI_KIT_EVENT: 'push' });
  assert.equal(push.code, 0, push.err);
  assert.deepEqual(push.json.gates.map((g) => [g.name, g.timeout, g.job_timeout, g.cache]), [
    ['gpu', 20, 30, { key: "grep -m1 'model name' /proc/cpuinfo", seeds: 1 }],
    ['img', 30, 30, null],
  ]);
  // A pull request plans a cache gate by its paths and on, as any gate.
  assert.deepEqual(plan({ ...env, CI_KIT_EVENT: 'pr', CI_KIT_REF: 'refs/pull/7/merge' }).json.gates.map((g) => g.name), ['gpu', 'img', 'unit']);
});

// head renames src/a.js to lib/a.js: a push touches lib/**, so it seeds gpu.
test('a cache gate\'s seeds are its jobs on a schedule and a push to the default branch, and only there', () => {
  const dir = join(repo, 'seeds-config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ci-kit.yml'), `version: 1
gates:
  - {name: gpu, run: x, cache: {key: "grep -m1 'model name' /proc/cpuinfo", seeds: 3}, paths: ["lib/**"]}
  - {name: unit, run: y}
`);
  const env = { CI_KIT_CONFIG: 'seeds-config/ci-kit.yml', CI_KIT_REF: 'refs/heads/main', CI_KIT_DEFAULT_BRANCH: 'main' };
  const jobs = (r) => {
    assert.equal(r.code, 0, r.err);
    return r.json.gates.map((g) => g.job);
  };
  const seeded = ['gpu', 'gpu (seed 2/3)', 'gpu (seed 3/3)'];
  assert.deepEqual(jobs(plan({ ...env, CI_KIT_EVENT: 'schedule', CI_KIT_BASE: '', CI_KIT_HEAD: '' })), seeded);
  assert.deepEqual(jobs(plan({ ...env, CI_KIT_EVENT: 'push' })), seeded);
  assert.deepEqual(jobs(plan({ ...env, CI_KIT_EVENT: 'push', CI_KIT_BASE: '' })), seeded, 'a push with no base seeds as a schedule does');
  const push = plan({ ...env, CI_KIT_EVENT: 'push' }).json;
  assert.deepEqual(push.selected, ['gpu']);
  // Every other run plans the gate once.
  assert.deepEqual(jobs(plan({ ...env, CI_KIT_EVENT: 'pr', CI_KIT_REF: 'refs/pull/7/merge' })), ['gpu', 'unit']);
  assert.deepEqual(jobs(plan({ ...env, CI_KIT_EVENT: 'ci-ref', CI_KIT_REF: 'refs/heads/ci/x-0123abcd-456789' })), ['gpu', 'unit']);
  assert.deepEqual(jobs(plan({ ...env, CI_KIT_EVENT: 'dispatch', CI_KIT_BASE: '', CI_KIT_GATES: 'gpu' })), ['gpu'], 'a dispatch on the default branch too');
});

// A consumer with no build_cache or cache, on the events it always sent: the plan is what it was before the caches, with
// the inert fields they added (a gate's build_cache: null, cache: null and job_timeout its timeout, cache_write: false),
// and the seeds' (a gate's job its name and seed: null, selected the gates' names).
test('a config without build_cache or cache plans as before on pr, ci-ref and dispatch', () => {
  const dir = join(repo, 'private-config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ci-kit.yml'), `version: 1
setup: {node: "22", install: pnpm install, pnpm: true}
gates:
  - {name: unit, run: pnpm test, lane: pool, cpus: 8, paths: ["src/**"]}
  - {name: e2e, run: pnpm e2e, lane: mac, setup: false, on: [ci-ref, dispatch], env: {E2E: "1"}}
  - {name: lint, run: pnpm lint}
`);
  const env = { CI_KIT_CONFIG: 'private-config/ci-kit.yml', CI_KIT_PRIVATE: 'true', CI_KIT_REF: 'refs/pull/7/merge', CI_KIT_DEFAULT_BRANCH: 'main' };
  const setup = { node: '22', pnpm: true, install: 'pnpm install', fetch_depth: 1, apt: [], brew: [], cask: [], script: '' };
  const unit = { name: 'unit', job: 'unit', seed: null, run: 'pnpm test', runs_on: ['self-hosted', 'ci-kit-pool', 'cpus-8'], timeout: 30, job_timeout: 30, setup, artifacts: [], env: {}, build_cache: null, cache: null };
  const e2e = {
    name: 'e2e', job: 'e2e', seed: null, run: 'pnpm e2e', runs_on: ['self-hosted', 'macOS', 'ARM64', 'ci-kit-mac'], timeout: 30, job_timeout: 30,
    setup: { node: '', pnpm: false, install: '', fetch_depth: 1, apt: [], brew: [], cask: [], script: '' }, artifacts: [], env: { E2E: '1' }, build_cache: null, cache: null,
  };
  const lint = { name: 'lint', job: 'lint', seed: null, run: 'pnpm lint', runs_on: ['ubuntu-latest'], timeout: 30, job_timeout: 30, setup, artifacts: [], env: {}, build_cache: null, cache: null };
  const pr = plan({ ...env, CI_KIT_EVENT: 'pr' });
  assert.equal(pr.code, 0, pr.err);
  assert.deepEqual(pr.json, { gates: [unit, lint], selected: ['unit', 'lint'], pool: true, pool_fallback: [], note: '', cache_write: false, apt_cache: '', apt_warm: [], apt_warm_images: [] });
  const ref = plan({ ...env, CI_KIT_EVENT: 'ci-ref', CI_KIT_REF: 'refs/heads/ci/x-0123abcd-456789', CI_KIT_HEAD_MESSAGE: 'ci-gate x\n\nCI-Gates: unit, e2e\n' });
  assert.deepEqual(ref.json, { gates: [unit, e2e], selected: ['unit', 'e2e'], pool: true, pool_fallback: [], note: '', cache_write: false, apt_cache: '', apt_warm: [], apt_warm_images: [] });
  const all = plan({ ...env, CI_KIT_EVENT: 'dispatch', CI_KIT_BASE: '', CI_KIT_REF: 'refs/heads/main' });
  assert.deepEqual(all.json, { gates: [unit, e2e, lint], selected: ['unit', 'e2e', 'lint'], pool: true, pool_fallback: [], note: '', cache_write: true, apt_cache: '', apt_warm: [], apt_warm_images: [] });
  // Such a caller never pushes to its default branch; if it did, nothing would run, and no pool box be woken.
  for (const before of [base, '']) {
    const push = plan({ ...env, CI_KIT_EVENT: 'push', CI_KIT_BASE: before, CI_KIT_REF: 'refs/heads/main' });
    assert.equal(push.code, 0, push.err);
    assert.deepEqual(push.json, { gates: [], selected: [], pool: false, pool_fallback: [], note: 'no gates selected', cache_write: true, apt_cache: '', apt_warm: [], apt_warm_images: [] });
  }
});

test('a PR without a base is refused rather than guessed', () => {
  const r = plan({ CI_KIT_EVENT: 'pr', CI_KIT_BASE: '' });
  assert.equal(r.code, 2);
  assert.match(r.err, /^ci-kit: CI_KIT_BASE and CI_KIT_HEAD are required for event pr/);
});

test('a gate with bases runs on a PR into a listed base only; pushes and dispatches are not filtered', () => {
  const dir = join(repo, 'bases-config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ci-kit.yml'), `version: 1
gates:
  - {name: mac, run: x, lane: hosted-macos, bases: [main]}
  - {name: unit, run: y}
`);
  const env = { CI_KIT_CONFIG: 'bases-config/ci-kit.yml' };
  assert.deepEqual(plan({ ...env, CI_KIT_EVENT: 'pr' }).json.gates.map((g) => g.name), ['mac', 'unit']);
  assert.deepEqual(plan({ ...env, CI_KIT_EVENT: 'pr', CI_KIT_BASE_REF: 'integration' }).json.gates.map((g) => g.name), ['unit']);
  assert.deepEqual(plan({ ...env, CI_KIT_EVENT: 'ci-ref', CI_KIT_BASE_REF: '' }).json.gates.map((g) => g.name), ['mac', 'unit']);
  assert.deepEqual(plan({ ...env, CI_KIT_EVENT: 'dispatch', CI_KIT_BASE: '', CI_KIT_BASE_REF: '' }).json.gates.map((g) => g.name), ['mac', 'unit']);
});

test('a PR without its base branch is refused when a gate has bases, and planned as before when none has', () => {
  const r = plan({ CI_KIT_EVENT: 'pr', CI_KIT_BASE_REF: '', CI_KIT_CONFIG: 'bases-config/ci-kit.yml' });
  assert.equal(r.code, 2);
  assert.match(r.err, /^ci-kit: CI_KIT_BASE_REF is required for event pr when a gate has bases/);
  // A caller whose Plan step does not pass CI_KIT_BASE_REF, with no bases in its config.
  const old = plan({ CI_KIT_EVENT: 'pr', CI_KIT_BASE_REF: undefined });
  assert.equal(old.code, 0, old.err);
  assert.deepEqual(old.json.gates.map((g) => g.name), ['unit', 'lib']);
});
