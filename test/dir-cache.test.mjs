// The directory cache (docs/adopting.md, "Directory cache") as gates.yml runs it: the steps' conditions against the
// planner's real output, and their bash run here for real in a sandbox (GNU find on Linux, BSD find and stat on macOS).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, truncateSync, rmSync, existsSync, realpathSync } from 'node:fs';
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
const HELD = "Note what the gate's cache holds";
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

function sandbox(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-kit-dir-cache-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'temp'));
  const files = { GITHUB_OUTPUT: join(root, 'output'), GITHUB_ENV: join(root, 'env'), GITHUB_STEP_SUMMARY: join(root, 'summary') };
  const env = { PATH: process.env.PATH, RUNNER_TEMP: join(root, 'temp'), RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64', ...files };
  const read = (path) => existsSync(path) ? readFileSync(path, 'utf8') : '';
  return {
    dir: join(root, 'temp', 'ci-kit-cache'),
    // As the runner runs a step: bash -eo pipefail, its outputs file fresh.
    run(script, extra = {}) {
      rmSync(files.GITHUB_OUTPUT, { force: true });
      const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { env: { ...env, ...extra }, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r;
    },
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
  assert.deepEqual([KEY, RESTORE, HELD, RUN, CHECK, SAVE].map(at), [...Array(6).keys()].map((i) => at(KEY) + i));
  assert.ok(at(SAVE) < at('Upload artifacts'));
  for (const name of [CLOCK, KEY]) {
    assert.equal(Boolean(evaluate(step(name).if, { matrix: { gate: cacheGate } })), true, name);
    assert.equal(Boolean(evaluate(step(name).if, { matrix: { gate: plainGate } })), false, name);
  }
  for (const name of [RESTORE, HELD]) assert.equal(step(name).if, "steps.cache_key.outputs.prefix != ''", name);
});

test('the job outlasts a cache gate\'s timeout, and only a cache gate\'s run has a bound of its own', () => {
  assert.equal(job['timeout-minutes'], '${{ matrix.gate.job_timeout }}');
  assert.deepEqual([cacheGate.timeout, cacheGate.job_timeout, plainGate.timeout, plainGate.job_timeout], [20, 30, 30, 30]);
  const bound = (minutes) => evaluate(step(RUN)['timeout-minutes'], { steps: { cache_key: { outputs: { minutes } } } });
  assert.equal(bound('17'), 17, 'a number, which a step timeout must be');
  assert.equal(bound(''), 0, 'no bound: the job\'s alone, as before');
  assert.equal(step(KEY).env.CI_KIT_TIMEOUT, '${{ matrix.gate.timeout }}');
  assert.equal(step(KEY).env.CI_KIT_CLOCK, '${{ steps.cache_clock.outputs.start }}');
});

test('the check and the save run after a failed or timed-out run, but not in a cancelled job', () => {
  const check = step(CHECK);
  const save = step(SAVE);
  const held = { cache_held: { outputs: { fingerprint: '0123456789abcdef' } } };
  assert.equal(evaluate(check.if, { steps: held }), true, 'a step timeout fails the step; the job is not cancelled');
  assert.equal(evaluate(check.if, { steps: held, cancelled: true }), false);
  assert.equal(evaluate(check.if, { steps: { cache_held: { outputs: { fingerprint: '' } } } }), false, 'nothing was restored to compare');
  assert.equal(evaluate(save.if, { steps: { cache_check: { outputs: { save: 'true' } } } }), true);
  assert.equal(evaluate(save.if, { steps: { cache_check: { outputs: { save: 'true' } } }, cancelled: true }), false);
  assert.equal(evaluate(save.if, { steps: { cache_check: { outputs: { save: '' } } } }), false);
});

test('no step of the cache decides the gate\'s result', () => {
  for (const name of [KEY, RESTORE, HELD, CHECK, SAVE]) assert.equal(step(name)['continue-on-error'], true, name);
  assert.equal(step(RUN)['continue-on-error'], undefined);
});

test('restore and save name the kit\'s directory and this run\'s key, and restore the newest entry of the prefix', () => {
  const restore = step(RESTORE);
  const save = step(SAVE);
  assert.match(restore.uses, /^actions\/cache\/restore@v\d+$/);
  assert.match(save.uses, /^actions\/cache\/save@v\d+$/);
  assert.equal(restore.with.path, '${{ runner.temp }}/ci-kit-cache');
  assert.match(step(KEY).run, /^dir=\$RUNNER_TEMP\/ci-kit-cache$/m, 'the directory the key step makes and exports');
  assert.equal(save.with.path, restore.with.path, 'the path is part of the cache version');
  const key = '${{ steps.cache_key.outputs.prefix }}-${{ github.run_id }}-${{ github.run_attempt }}';
  assert.equal(restore.with.key, key);
  assert.equal(save.with.key, key);
  assert.equal(step(CHECK).env.CI_KIT_SAVE_KEY, key);
  assert.equal(restore.with['restore-keys'], '${{ steps.cache_key.outputs.prefix }}-');
});

test('the key step empties and exports the directory, keys the entry by the command\'s output, and bounds the run', (t) => {
  const s = sandbox(t);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'stale'), 'a self-hosted runner\'s last job');
  const clock = Math.floor(Date.now() / 1000) - 290;
  s.run(step(KEY).run, {
    CI_KIT_CACHE_KEY: 'echo "model name : AMD EPYC 7763"; echo noise >&2', CI_KIT_GATE: 'gpu', CI_KIT_CLOCK: String(clock), CI_KIT_TIMEOUT: '30',
  });
  assert.deepEqual(s.outputs(), { minutes: '25', prefix: `ci-kit-dir-v1-gpu-Linux-X64-${sha16('model name : AMD EPYC 7763')}` });
  assert.equal(s.exported(), `CI_KIT_CACHE_DIR=${s.dir}\n`);
  assert.ok(existsSync(s.dir));
  assert.ok(!existsSync(join(s.dir, 'stale')));
});

test('a key command that fails or prints nothing leaves the gate without its cache, and the run still bounded', (t) => {
  const s = sandbox(t);
  const now = Math.floor(Date.now() / 1000);
  for (const [key, why] of [['grep -m1 nothing /dev/null', 'failed (1)'], ['true', 'printed nothing'], ['printf "  \\n\\t\\n"', 'printed nothing']]) {
    const r = s.run(step(KEY).run, { CI_KIT_CACHE_KEY: key, CI_KIT_GATE: 'gpu', CI_KIT_CLOCK: String(now - 3600), CI_KIT_TIMEOUT: '30' });
    assert.match(r.stdout, new RegExp(`^::notice::ci-kit: the cache key command of gpu ${why.replace(/[()]/g, '\\$&')}; the gate runs without its cache$`, 'm'), key);
    assert.deepEqual(s.outputs(), { minutes: '1' }, 'past its timeout, the run still gets a minute');
    assert.ok(existsSync(s.dir), 'CI_KIT_CACHE_DIR names a directory whatever the key does');
  }
});

// The held step after the restore, a run, then the check: what each decides from what the run left.
function cycle(s, { restored = '', before = () => {}, during = () => {} }) {
  mkdirSync(s.dir, { recursive: true });
  before(s.dir);
  const extra = { CI_KIT_CACHE_DIR: s.dir, CI_KIT_GATE: 'gpu', CI_KIT_RESTORED: restored };
  s.run(step(HELD).run, extra);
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
