// The directory cache (docs/adopting.md, "Directory cache") as gates.yml runs it: the steps' conditions against the
// planner's real output, and their bash run here for real in a sandbox (GNU find on Linux, BSD find and stat on macOS).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, appendFileSync, truncateSync, rmSync, existsSync, realpathSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../vendor/yaml/dist/index.js';
import { parseConfig } from '../plan/config.mjs';
import { planOutput } from '../plan/select.mjs';

const workflow = parse(readFileSync(new URL('../.github/workflows/gates.yml', import.meta.url), 'utf8'));
const job = workflow.jobs.gate;
const steps = job.steps;
const step = (name) => {
  const found = steps.find((s) => s.name === name);
  assert.ok(found, `no step "${name}"`);
  return found;
};
const CLOCK = "Start the cache gate's clock";
const KEY = "Key the gate's cache";
const RESTORE = "Restore the gate's cache";
const READY = "Note the gate's cache and bound its run";
const RUN = 'Run ${{ matrix.gate.name }}';
const CHECK = "Check the gate's cache for changes";
const SAVE = "Save the gate's cache";

// GitHub's expression operators behave here as in JavaScript for the values these expressions compare: an object is
// truthy, null falsy, and && and || yield an operand. A step output that is not set reads as ''.
const evaluate = (expression, context) => Function(...Object.keys(context), 'fromJSON', 'cancelled',
  `return (${expression.replace(/^\$\{\{\s*|\s*\}\}$/g, '')});`)(...Object.values(context), JSON.parse, () => context.cancelled ?? false);

const config = parseConfig(`version: 1
gates:
  - {name: gpu, run: x, timeout: 20, cache: {key: "grep -m1 'model name' /proc/cpuinfo"}}
  - {name: unit, run: y}
`, { isPrivate: false });
const [cacheGate, plainGate] = planOutput(config, config.gates).gates;

const sha16 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const now = () => Math.floor(Date.now() / 1000);

// A runner's layout: the checkout at <work>/<repo>/<repo>, its temp at <work>/_temp.
function sandbox(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-kit-dir-cache-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const temp = join(root, 'work', '_temp');
  const workspace = join(root, 'work', 'repo', 'repo');
  mkdirSync(temp, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const files = { GITHUB_OUTPUT: join(root, 'output'), GITHUB_ENV: join(root, 'env'), GITHUB_STEP_SUMMARY: join(root, 'summary') };
  const env = { PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_WORKSPACE: workspace, RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64', ...files };
  const read = (path) => existsSync(path) ? readFileSync(path, 'utf8') : '';
  const args = (script) => ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script];
  return {
    root, env,
    dir: join(temp, 'ci-kit-cache'),
    group: join(temp, 'ci-kit-run.pgid'),
    // As the runner runs a step: bash -eo pipefail, its outputs file fresh.
    run(script, extra = {}, status = 0) {
      rmSync(files.GITHUB_OUTPUT, { force: true });
      const r = spawnSync('bash', args(script), { env: { ...env, ...extra }, encoding: 'utf8' });
      assert.equal(r.status, status, r.stderr);
      return r;
    },
    start: (script, extra = {}) => spawn('bash', args(script), { env: { ...env, ...extra }, stdio: 'ignore' }),
    outputs: () => Object.fromEntries(read(files.GITHUB_OUTPUT).trim().split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2))),
    exported: () => read(files.GITHUB_ENV),
    summary: () => read(files.GITHUB_STEP_SUMMARY),
  };
}

test('a cache gate starts its clock first, keys and restores just before its run, and checks and saves just after', () => {
  const names = steps.map((s) => s.name);
  assert.equal(names[0], CLOCK, 'the clock counts from the job\'s first step');
  const at = (name) => names.indexOf(name);
  assert.ok(at('Install') < at(KEY), 'the key command sees what the run sees');
  assert.deepEqual([KEY, RESTORE, READY, RUN, CHECK, SAVE].map(at), [...Array(6).keys()].map((i) => at(KEY) + i));
  assert.ok(at(SAVE) < at('Upload artifacts'));
  for (const name of [CLOCK, KEY, READY]) {
    assert.equal(Boolean(evaluate(step(name).if, { matrix: { gate: cacheGate } })), true, name);
    assert.equal(Boolean(evaluate(step(name).if, { matrix: { gate: plainGate } })), false, name);
  }
  assert.equal(step(RESTORE).if, "steps.cache_key.outputs.prefix != ''");
  for (const name of ['CI_KIT_BASE', 'CI_KIT_HEAD', 'CI_KIT_GATES']) assert.equal(step(KEY).env[name], step(RUN).env[name], name);
});

test('the job outlasts a cache gate\'s timeout, and only a cache gate\'s run has a bound of its own', () => {
  assert.equal(job['timeout-minutes'], '${{ matrix.gate.job_timeout }}');
  assert.deepEqual([cacheGate.timeout, cacheGate.job_timeout, plainGate.timeout, plainGate.job_timeout], [20, 30, 30, 30]);
  const bound = (minutes) => evaluate(step(RUN)['timeout-minutes'], { steps: { cache_ready: { outputs: { minutes } } } });
  assert.equal(bound('17'), 17, 'a number, which a step timeout must be');
  assert.equal(bound(''), 0, 'no bound: the job\'s alone, as before');
  assert.equal(step(READY).env.CI_KIT_TIMEOUT, '${{ matrix.gate.timeout }}');
  assert.equal(step(READY).env.CI_KIT_CLOCK, '${{ steps.cache_clock.outputs.start }}');
  // The steps that wait on a command or on the cache service end well inside the job's 10 minutes past the run.
  assert.deepEqual([KEY, RESTORE, SAVE].map((name) => step(name)['timeout-minutes']), [5, 10, 5]);
  assert.ok(step(SAVE)['timeout-minutes'] < cacheGate.job_timeout - cacheGate.timeout);
});

test('the check and the save run after a failed or timed-out run, but not in a cancelled job', () => {
  const check = step(CHECK);
  const save = step(SAVE);
  const ready = { cache_ready: { outputs: { fingerprint: '0123456789abcdef' } } };
  assert.equal(evaluate(check.if, { steps: ready }), true, 'a step timeout fails the step; the job is not cancelled');
  assert.equal(evaluate(check.if, { steps: ready, cancelled: true }), false);
  assert.equal(evaluate(check.if, { steps: { cache_ready: { outputs: { fingerprint: '' } } } }), false, 'no cache to compare');
  assert.equal(evaluate(save.if, { steps: { cache_check: { outputs: { save: 'true' } } } }), true);
  assert.equal(evaluate(save.if, { steps: { cache_check: { outputs: { save: 'true' } } }, cancelled: true }), false);
  assert.equal(evaluate(save.if, { steps: { cache_check: { outputs: { save: '' } } } }), false);
});

test('no step of the cache decides the gate\'s result', () => {
  for (const name of [KEY, RESTORE, READY, CHECK, SAVE]) assert.equal(step(name)['continue-on-error'], true, name);
  assert.equal(step(RUN)['continue-on-error'], undefined);
});

test('restore and save name the directory by one path on every runner, and this run\'s key', () => {
  const restore = step(RESTORE);
  const save = step(SAVE);
  assert.match(restore.uses, /^actions\/cache\/restore@v\d+$/);
  assert.match(save.uses, /^actions\/cache\/save@v\d+$/);
  // Relative to the checkout: the path is part of the cache version, and a pool runner's work directory is named after
  // its allocation.
  assert.equal(restore.with.path, '../../_temp/ci-kit-cache');
  assert.equal(save.with.path, restore.with.path);
  assert.match(step(KEY).run, /^dir=\$RUNNER_TEMP\/ci-kit-cache$/m);
  const key = '${{ steps.cache_key.outputs.prefix }}-${{ github.run_id }}-${{ github.run_attempt }}';
  assert.equal(restore.with.key, key);
  assert.equal(save.with.key, key);
  assert.equal(step(CHECK).env.CI_KIT_SAVE_KEY, key);
  assert.equal(restore.with['restore-keys'], '${{ steps.cache_key.outputs.prefix }}-');
});

test('the key step empties and exports the directory and keys the entry by the command\'s output', (t) => {
  const s = sandbox(t);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'stale'), 'a self-hosted runner\'s last job');
  const r = s.run(step(KEY).run, { CI_KIT_CACHE_KEY: 'echo "model name : AMD EPYC 7763"; echo noise >&2', CI_KIT_GATE: 'gpu' });
  assert.deepEqual(s.outputs(), { prefix: `ci-kit-dir-v1-gpu-Linux-X64-${sha16('model name : AMD EPYC 7763')}` });
  assert.equal(s.exported(), `CI_KIT_CACHE_DIR=${s.dir}\n`);
  assert.ok(existsSync(s.dir));
  assert.ok(!existsSync(join(s.dir, 'stale')));
  assert.match(r.stdout, /^ci-kit: the cache entry ci-kit-dir-v1-gpu-Linux-X64-[0-9a-f]{16}, keyed by: /m);
});

test('the key\'s output is logged on one line, where no line of it reads as a workflow command', (t) => {
  const s = sandbox(t);
  const r = s.run(step(KEY).run, { CI_KIT_CACHE_KEY: 'printf "cpu\\n::error::not a command\\n"', CI_KIT_GATE: 'gpu' });
  assert.equal(r.stdout.split('\n').filter((line) => line.startsWith('::')).length, 0, r.stdout);
  assert.equal(s.outputs().prefix, `ci-kit-dir-v1-gpu-Linux-X64-${sha16('cpu\n::error::not a command')}`);
});

test('a key command that fails or prints nothing, or a runner of another layout, leaves the gate without its cache', (t) => {
  for (const [key, why] of [['grep -m1 nothing /dev/null', 'failed \\(1\\)'], ['true', 'printed nothing'], ['printf "  \\n\\t\\n"', 'printed nothing']]) {
    const s = sandbox(t);
    const r = s.run(step(KEY).run, { CI_KIT_CACHE_KEY: key, CI_KIT_GATE: 'gpu' });
    assert.match(r.stdout, new RegExp(`^::notice::ci-kit: the cache key command of gpu ${why}; the gate runs without its cache$`, 'm'), key);
    assert.deepEqual(s.outputs(), {});
    assert.ok(existsSync(s.dir), 'CI_KIT_CACHE_DIR names a directory whatever the key does');
  }
  const s = sandbox(t);
  const elsewhere = join(s.root, 'checkout');
  mkdirSync(elsewhere);
  const r = s.run(step(KEY).run, { CI_KIT_CACHE_KEY: 'echo cpu', CI_KIT_GATE: 'gpu', GITHUB_WORKSPACE: elsewhere });
  assert.match(r.stdout, /^::notice::ci-kit: the runner's temp is not \.\.\/\.\.\/_temp from the checkout; gpu runs without its cache$/m);
  assert.deepEqual(s.outputs(), {});
  assert.equal(s.exported(), `CI_KIT_CACHE_DIR=${s.dir}\n`);
});

test('the run\'s bound is what is left of the timeout right before it, a minute at least, cache or no cache', (t) => {
  const s = sandbox(t);
  mkdirSync(s.dir, { recursive: true });
  const extra = { CI_KIT_CACHE_DIR: s.dir, CI_KIT_TIMEOUT: '30', CI_KIT_PREFIX: '', CI_KIT_RESTORED: '' };
  s.run(step(READY).run, { ...extra, CI_KIT_CLOCK: String(now() - 290) });
  assert.deepEqual(s.outputs(), { minutes: '25' }, 'no cache: a bound, and nothing noted');
  assert.equal(s.exported(), `CI_KIT_RUN_GROUP=${s.group}\n`);
  s.run(step(READY).run, { ...extra, CI_KIT_CLOCK: String(now() - 3600), CI_KIT_PREFIX: 'p' });
  assert.equal(s.outputs().minutes, '1', 'past its timeout, the run still gets a minute');
});

test('a restore that brought no entry leaves the directory empty; one that did is kept', (t) => {
  const s = sandbox(t);
  const extra = { CI_KIT_CACHE_DIR: s.dir, CI_KIT_TIMEOUT: '30', CI_KIT_CLOCK: String(now()), CI_KIT_PREFIX: 'p' };
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'half'), 'a restore that failed part way');
  s.run(step(READY).run, { ...extra, CI_KIT_RESTORED: '' });
  assert.ok(!existsSync(join(s.dir, 'half')));
  const empty = s.outputs().fingerprint;
  writeFileSync(join(s.dir, 'entry'), 'restored');
  s.run(step(READY).run, { ...extra, CI_KIT_RESTORED: 'p-8-1' });
  assert.ok(existsSync(join(s.dir, 'entry')));
  assert.notEqual(s.outputs().fingerprint, empty);
});

// The note before the run, a run, then the check: what each decides from what the run left.
function cycle(s, { restored = '', before = () => {}, during = () => {} }) {
  mkdirSync(s.dir, { recursive: true });
  before(s.dir);
  const extra = { CI_KIT_CACHE_DIR: s.dir, CI_KIT_GATE: 'gpu', CI_KIT_RESTORED: restored };
  s.run(step(READY).run, { ...extra, CI_KIT_PREFIX: 'p', CI_KIT_CLOCK: String(now()), CI_KIT_TIMEOUT: '30' });
  const held = s.outputs().fingerprint;
  assert.match(held, /^[0-9a-f]{16}$/);
  during(s.dir);
  const r = s.run(step(CHECK).run, { ...extra, CI_KIT_HELD: held, CI_KIT_SAVE_KEY: 'ci-kit-dir-v1-gpu-Linux-X64-0123456789abcdef-9-1' });
  return { save: s.outputs().save === 'true', stdout: r.stdout, summary: s.summary() };
}

test('a run that adds to an empty directory saves it, and the summary says so in one line', (t) => {
  const s = sandbox(t);
  const r = cycle(s, { during: (dir) => { mkdirSync(join(dir, 'ab')); writeFileSync(join(dir, 'ab', 'cdef'), 'shader'); } });
  assert.equal(r.save, true);
  assert.equal(r.summary, 'ci-kit cache of gpu: nothing to restore; changed by the run, saving 0.0 MB as ci-kit-dir-v1-gpu-Linux-X64-0123456789abcdef-9-1\n');
});

test('a run that only reads, or rewrites a file at its size, saves nothing; one that grows a file saves', (t) => {
  const restored = 'ci-kit-dir-v1-gpu-Linux-X64-0123456789abcdef-8-1';
  const before = (dir) => { writeFileSync(join(dir, 'index'), 'aaaa'); writeFileSync(join(dir, 'cache.db'), 'x'.repeat(6400)); };
  const reads = cycle(sandbox(t), { restored, before, during: (dir) => readFileSync(join(dir, 'cache.db')) });
  assert.equal(reads.save, false);
  assert.equal(reads.summary, `ci-kit cache of gpu: restored ${restored}; unchanged by the run (0.0 MB), not saved\n`);
  // An LRU index stamping its access times in place.
  assert.equal(cycle(sandbox(t), { restored, before, during: (dir) => writeFileSync(join(dir, 'index'), 'bbbb') }).save, false);
  assert.equal(cycle(sandbox(t), { restored, before, during: (dir) => appendFileSync(join(dir, 'cache.db'), 'entry') }).save, true);
});

test('a directory over 1 GiB is not saved, with a notice', (t) => {
  const s = sandbox(t);
  // Sparse: its size is what a save would upload, while it takes no disk here.
  const r = cycle(s, { during: (dir) => { writeFileSync(join(dir, 'big'), ''); truncateSync(join(dir, 'big'), 2 ** 30 + 1); } });
  assert.equal(r.save, false);
  assert.match(r.stdout, /^::notice::ci-kit: the cache directory of gpu holds 1073\.7 MB, over 1 GiB: not saved$/m);
  assert.match(r.summary, /; 1073\.7 MB, over 1 GiB, not saved\n$/);
  assert.equal(cycle(sandbox(t), { during: (dir) => { writeFileSync(join(dir, 'big'), ''); truncateSync(join(dir, 'big'), 2 ** 30); } }).save, true);
});

test('a run cut short leaves its processes, and the check stops them before it reads the directory', async (t) => {
  const s = sandbox(t);
  mkdirSync(s.dir, { recursive: true });
  const ready = { CI_KIT_CACHE_DIR: s.dir, CI_KIT_PREFIX: 'p', CI_KIT_RESTORED: '', CI_KIT_CLOCK: String(now()), CI_KIT_TIMEOUT: '30' };
  s.run(step(READY).run, ready);
  const held = s.outputs().fingerprint;
  // The run step as the runner ends it at its timeout: SIGINT, then SIGTERM, to the step's bash alone.
  const run = s.start(step(RUN).run, { CI_KIT_CACHE_DIR: s.dir, CI_KIT_RUN_GROUP: s.group, CI_KIT_RUN: 'touch "$CI_KIT_CACHE_DIR/compiled"; sleep 300' });
  for (let i = 0; i < 50 && !existsSync(join(s.dir, 'compiled')); i++) await sleep(100);
  const pgid = Number(readFileSync(s.group, 'utf8'));
  const exited = once(run, 'exit');
  run.kill('SIGINT');
  await sleep(500);
  if (run.exitCode === null && run.signalCode === null) run.kill('SIGTERM');
  await exited;
  const alive = () => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
  t.after(() => { if (alive()) process.kill(-pgid, 'SIGKILL'); });
  assert.equal(alive(), true, 'the step ended, its run did not');
  const r = s.run(step(CHECK).run, { CI_KIT_CACHE_DIR: s.dir, CI_KIT_RUN_GROUP: s.group, CI_KIT_GATE: 'gpu', CI_KIT_HELD: held, CI_KIT_RESTORED: '', CI_KIT_SAVE_KEY: 'k' });
  assert.match(r.stdout, /^ci-kit: stopped what was left of the run$/m);
  assert.equal(alive(), false);
  assert.equal(s.outputs().save, 'true');
});

test('a run in its own group returns its status; every other gate\'s run is the plain command', (t) => {
  const s = sandbox(t);
  s.run(step(RUN).run, { CI_KIT_RUN_GROUP: s.group, CI_KIT_RUN: 'echo ran; exit 3' }, 3);
  assert.match(readFileSync(s.group, 'utf8'), /^\d+\n$/);
  rmSync(s.group);
  const r = s.run(step(RUN).run, { CI_KIT_RUN: 'echo ran; exit 4' }, 4);
  assert.equal(r.stdout, 'ran\n');
  assert.ok(!existsSync(s.group));
});
