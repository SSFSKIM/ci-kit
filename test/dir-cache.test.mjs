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
const UPLOAD = 'Upload artifacts';

// GitHub's expression operators behave here as in JavaScript for the values these expressions compare: an object is
// truthy, null falsy, and && and || yield an operand. A step output that is not set reads as ''.
const format = (template, ...args) => template.replace(/\{(\d+)\}/g, (_, i) => String(args[i]));
const evaluate = (expression, context) => Function(...Object.keys(context), 'fromJSON', 'cancelled', 'format',
  `return (${expression.replace(/^\$\{\{\s*|\s*\}\}$/g, '')});`)(...Object.values(context), JSON.parse, () => context.cancelled ?? false, format);

const config = parseConfig(`version: 1
gates:
  - {name: gpu, run: x, timeout: 20, cache: {key: "grep -m1 'model name' /proc/cpuinfo", seeds: 3}}
  - {name: unit, run: y}
`, { isPrivate: false });
const [cacheGate, plainGate] = planOutput(config, config.gates).gates;
// A seed run's: the gate's own job, then its copies.
const [ownJob, seedCopy] = planOutput(config, config.gates, { seeding: true }).gates;

const sha16 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const now = () => Math.floor(Date.now() / 1000);

// A runner's layout: the checkout at <work>/<repo>/<repo>, with its .git, and the temp at <work>/_temp.
function sandbox(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-kit-dir-cache-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const temp = join(root, 'work', '_temp');
  const workspace = join(root, 'work', 'repo', 'repo');
  mkdirSync(temp, { recursive: true });
  mkdirSync(join(workspace, '.git'), { recursive: true });
  const files = { GITHUB_OUTPUT: join(root, 'output'), GITHUB_ENV: join(root, 'env'), GITHUB_STEP_SUMMARY: join(root, 'summary') };
  const env = { PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_WORKSPACE: workspace, RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64', GITHUB_RUN_ID: '9', GITHUB_RUN_ATTEMPT: '2', ...files };
  const read = (path) => existsSync(path) ? readFileSync(path, 'utf8') : '';
  const args = (script) => ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script];
  return {
    root, env, workspace,
    dir: join(workspace, '.git', 'ci-kit-cache'),
    record: join(temp, 'ci-kit-run'),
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

test('a seed copy is a job of its own name, told and keyed as its gate, its artifacts apart', () => {
  assert.deepEqual([ownJob.job, seedCopy.job], ['gpu', 'gpu (seed 2/3)']);
  assert.equal(evaluate(job.name, { matrix: { gate: seedCopy } }), 'gpu (seed 2/3)');
  assert.equal(evaluate(job.name, { matrix: { gate: plainGate } }), 'unit');
  // The entry is named by the gate, so a copy restores and fills the gate's own.
  assert.equal(step(KEY).env.CI_KIT_GATE, '${{ matrix.gate.name }}');
  // CI_KIT_GATES names each gate once, however many jobs it has.
  for (const name of ['Install', KEY, RUN]) assert.equal(step(name).env.CI_KIT_GATES, '${{ needs.plan.outputs.selected }}', name);
  assert.equal(workflow.jobs.plan.outputs.selected, '${{ steps.plan.outputs.selected }}');
  assert.match(workflow.jobs.plan.steps.find((s) => s.id === 'plan').run, /^ +echo "selected=\$\(jq -r '\.selected \| join\(","\)' "\$RUNNER_TEMP\/plan\.json"\)"$/m);
  // An artifact name is unique in its run and holds no `/`.
  const artifact = (gate) => evaluate(step(UPLOAD).with.name, { matrix: { gate } });
  assert.deepEqual([artifact(ownJob), artifact(seedCopy), artifact(plainGate)], ['gpu', 'gpu (seed 2)', 'unit']);
});

test('the job outlasts a cache gate\'s timeout, and only a cache gate\'s run has a bound of its own', () => {
  assert.equal(job['timeout-minutes'], '${{ matrix.gate.job_timeout }}');
  assert.deepEqual([cacheGate.timeout, cacheGate.job_timeout, plainGate.timeout, plainGate.job_timeout], [20, 30, 30, 30]);
  const bound = (minutes) => evaluate(step(RUN)['timeout-minutes'], { steps: { cache_ready: { outputs: { minutes } } } });
  assert.equal(bound('17'), 17, 'a number, which a step timeout must be');
  assert.equal(bound(''), 0, 'no bound: the job\'s alone, as before');
  assert.equal(step(READY).env.CI_KIT_TIMEOUT, '${{ matrix.gate.timeout }}');
  assert.equal(step(READY).env.CI_KIT_CLOCK, '${{ steps.cache_clock.outputs.start }}');
  // The steps that wait on a command or on the cache service are bounded, the restore by what is left of the work's
  // time, so that past the work's end the key (2), a restore (1), the run (1), the check's stop (under 1) and the save
  // (4) fit the job's 10 minutes.
  assert.equal(step(KEY)['timeout-minutes'], 2);
  assert.equal(step(SAVE)['timeout-minutes'], 4);
  const restore = (minutes) => evaluate(step(RESTORE)['timeout-minutes'], { steps: { cache_key: { outputs: { restore_minutes: minutes } } } });
  assert.equal(restore('3'), 3);
  assert.equal(restore(''), 10);
  assert.ok(2 + 1 + 1 + 1 + step(SAVE)['timeout-minutes'] < cacheGate.job_timeout - cacheGate.timeout);
});

test('the check and the save run after a failed or timed-out run, but not in a cancelled job', () => {
  const check = step(CHECK);
  const save = step(SAVE);
  // Whether or not there is a cache to compare: what the run left running is stopped either way.
  assert.equal(Boolean(evaluate(check.if, { matrix: { gate: cacheGate } })), true, 'a step timeout fails the step; the job is not cancelled');
  assert.equal(Boolean(evaluate(check.if, { matrix: { gate: cacheGate }, cancelled: true })), false);
  assert.equal(Boolean(evaluate(check.if, { matrix: { gate: plainGate } })), false);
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
  // In the checkout: the path is part of the cache version, a pool runner's work directory is named after its
  // allocation, and actions/cache refuses a path with a .. segment.
  assert.equal(restore.with.path, '.git/ci-kit-cache');
  assert.equal(save.with.path, restore.with.path);
  assert.match(step(KEY).run, /^dir=\$GITHUB_WORKSPACE\/\.git\/ci-kit-cache$/m);
  const key = '${{ steps.cache_key.outputs.key }}';
  assert.equal(restore.with.key, key);
  assert.equal(save.with.key, key);
  assert.equal(step(CHECK).env.CI_KIT_SAVE_KEY, key);
  assert.equal(restore.with['restore-keys'], '${{ steps.cache_key.outputs.prefix }}-');
});

test('the key step empties and exports the directory and keys the entry by the command\'s output', (t) => {
  const s = sandbox(t);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'stale'), 'a self-hosted runner\'s last job');
  const r = s.run(step(KEY).run, {
    CI_KIT_CACHE_KEY: 'echo "model name : AMD EPYC 7763"; echo noise >&2', CI_KIT_GATE: 'gpu', CI_KIT_CLOCK: String(now() - 290), CI_KIT_TIMEOUT: '30',
  });
  const prefix = `ci-kit-dir-v1-gpu-Linux-X64-${sha16('model name : AMD EPYC 7763')}`;
  assert.deepEqual(s.outputs(), { restore_minutes: '10', prefix, key: `${prefix}-9-2` });
  assert.equal(s.exported(), `CI_KIT_CACHE_DIR=${s.dir}\n`);
  assert.ok(existsSync(s.dir));
  assert.ok(!existsSync(join(s.dir, 'stale')));
  assert.match(r.stdout, /^ci-kit: the cache entry ci-kit-dir-v1-gpu-Linux-X64-[0-9a-f]{16}, keyed by: /m);
});

test('a seed copy saves under a key of its own, which its gate\'s prefix still restores', (t) => {
  const s = sandbox(t);
  const keyed = (seed) => {
    s.run(step(KEY).run, { CI_KIT_CACHE_KEY: 'echo cpu', CI_KIT_GATE: 'gpu', CI_KIT_SEED: seed, CI_KIT_CLOCK: String(now()), CI_KIT_TIMEOUT: '30' });
    return s.outputs();
  };
  const own = keyed('');
  const copy = keyed('3');
  assert.equal(copy.prefix, own.prefix);
  assert.deepEqual([own.key, copy.key], [`${own.prefix}-9-2`, `${own.prefix}-9-2-3`]);
  assert.equal(step(KEY).env.CI_KIT_SEED, '${{ matrix.gate.seed }}');
});

test('the key\'s output is logged on one line, where no line of it reads as a workflow command', (t) => {
  const s = sandbox(t);
  const r = s.run(step(KEY).run, { CI_KIT_CACHE_KEY: 'printf "cpu\\n::error::not a command\\n"', CI_KIT_GATE: 'gpu', CI_KIT_CLOCK: String(now()), CI_KIT_TIMEOUT: '30' });
  assert.equal(r.stdout.split('\n').filter((line) => line.startsWith('::')).length, 0, r.stdout);
  assert.equal(s.outputs().prefix, `ci-kit-dir-v1-gpu-Linux-X64-${sha16('cpu\n::error::not a command')}`);
});

test('a key command that fails or prints nothing, or a checkout without .git, leaves the gate without its cache', (t) => {
  for (const [key, why] of [['grep -m1 nothing /dev/null', 'failed \\(1\\)'], ['true', 'printed nothing'], ['printf "  \\n\\t\\n"', 'printed nothing']]) {
    const s = sandbox(t);
    const r = s.run(step(KEY).run, { CI_KIT_CACHE_KEY: key, CI_KIT_GATE: 'gpu', CI_KIT_CLOCK: String(now()), CI_KIT_TIMEOUT: '30' });
    assert.match(r.stdout, new RegExp(`^::notice::ci-kit: the cache key command of gpu ${why}; the gate runs without its cache$`, 'm'), key);
    assert.deepEqual(s.outputs(), {});
    assert.ok(existsSync(s.dir), 'CI_KIT_CACHE_DIR names a directory whatever the key does');
  }
  // actions/checkout without git on PATH downloads the tree alone.
  const s = sandbox(t);
  rmSync(join(s.workspace, '.git'), { recursive: true });
  const r = s.run(step(KEY).run, { CI_KIT_CACHE_KEY: 'echo cpu', CI_KIT_GATE: 'gpu', CI_KIT_CLOCK: String(now()), CI_KIT_TIMEOUT: '30' });
  assert.match(r.stdout, /^::notice::ci-kit: the checkout has no \.git to keep the cache in; gpu runs without its cache$/m);
  assert.deepEqual(s.outputs(), {});
  assert.equal(s.exported(), `CI_KIT_CACHE_DIR=${join(s.env.RUNNER_TEMP, 'ci-kit-cache')}\n`);
  assert.ok(!existsSync(join(s.workspace, '.git')), 'no .git is made where the checkout has none');
});

test('the restore\'s bound is what is left of the gate\'s timeout, 10 minutes at most and a minute at least', (t) => {
  const s = sandbox(t);
  const key = (clock) => {
    s.run(step(KEY).run, { CI_KIT_CACHE_KEY: 'echo cpu', CI_KIT_GATE: 'gpu', CI_KIT_CLOCK: String(clock), CI_KIT_TIMEOUT: '20' });
    return s.outputs().restore_minutes;
  };
  assert.equal(key(now()), '10');
  assert.equal(key(now() - 16 * 60 - 10), '3');
  assert.equal(key(now() - 3600), '1');
});

test('the run\'s bound is what is left of the timeout right before it, a minute at least, cache or no cache', (t) => {
  const s = sandbox(t);
  mkdirSync(s.dir, { recursive: true });
  const extra = { CI_KIT_CACHE_DIR: s.dir, CI_KIT_GATE: 'gpu', CI_KIT_TIMEOUT: '30', CI_KIT_PREFIX: '', CI_KIT_RESTORE: '', CI_KIT_RESTORED: '' };
  s.run(step(READY).run, { ...extra, CI_KIT_CLOCK: String(now() - 290) });
  assert.deepEqual(s.outputs(), { minutes: '25' }, 'no cache: a bound, and nothing noted');
  assert.equal(s.exported(), `CI_KIT_RUN_RECORD=${s.record}\n`);
  s.run(step(READY).run, { ...extra, CI_KIT_CLOCK: String(now() - 3600), CI_KIT_PREFIX: 'p', CI_KIT_RESTORE: 'success' });
  assert.equal(s.outputs().minutes, '1', 'past its timeout, the run still gets a minute');
});

test('a restore that did not finish leaves the gate without its cache for the run', (t) => {
  const s = sandbox(t);
  mkdirSync(s.dir, { recursive: true });
  const r = s.run(step(READY).run, {
    CI_KIT_CACHE_DIR: s.dir, CI_KIT_GATE: 'gpu', CI_KIT_TIMEOUT: '30', CI_KIT_CLOCK: String(now()), CI_KIT_PREFIX: 'p', CI_KIT_RESTORE: 'failure', CI_KIT_RESTORED: '',
  });
  assert.match(r.stdout, /^::notice::ci-kit: the restore of the cache of gpu did not finish; the gate runs without its cache$/m);
  assert.deepEqual(s.outputs(), { minutes: '30' }, 'no fingerprint: nothing is saved');
});

test('a restore that brought no entry leaves the directory empty; one that did is kept', (t) => {
  const s = sandbox(t);
  const extra = { CI_KIT_CACHE_DIR: s.dir, CI_KIT_GATE: 'gpu', CI_KIT_TIMEOUT: '30', CI_KIT_CLOCK: String(now()), CI_KIT_PREFIX: 'p', CI_KIT_RESTORE: 'success' };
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

test('a seed copy whose restore brought an entry stops: no run, no save, one line in its summary', (t) => {
  const s = sandbox(t);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'entry'), 'restored');
  const restored = 'ci-kit-dir-v1-gpu-Linux-X64-0123456789abcdef-8-1';
  const extra = {
    CI_KIT_CACHE_DIR: s.dir, CI_KIT_GATE: 'gpu', CI_KIT_JOB: 'gpu (seed 2/3)', CI_KIT_SEED: '2', CI_KIT_TIMEOUT: '30', CI_KIT_CLOCK: String(now()),
    CI_KIT_PREFIX: 'ci-kit-dir-v1-gpu-Linux-X64-0123456789abcdef', CI_KIT_RESTORE: 'success', CI_KIT_RESTORED: restored,
  };
  const r = s.run(step(READY).run, extra);
  assert.deepEqual(s.outputs(), { minutes: '30', stop: 'true' }, 'no fingerprint: the check has nothing to save');
  const line = `ci-kit cache of gpu (seed 2/3): restored ${restored}; its key is seeded, so this copy skips the run and the save\n`;
  assert.equal(s.summary(), line);
  assert.ok(r.stdout.endsWith(line), r.stdout);
  assert.ok(existsSync(join(s.dir, 'entry')));
  // The run is skipped, and the check after it neither stops nor saves anything.
  assert.equal(evaluate(step(RUN).if, { steps: { cache_ready: { outputs: { stop: 'true' } } } }), false);
  assert.equal(evaluate(step(RUN).if, { steps: { cache_ready: { outputs: { stop: '' } } } }), true);
  assert.equal(evaluate(step(RUN).if, { steps: { cache_ready: { outputs: {} } } }), true, 'a gate without a cache runs');
  s.run(step(CHECK).run, { CI_KIT_CACHE_DIR: s.dir, CI_KIT_RUN_RECORD: s.record, CI_KIT_GATE: 'gpu', CI_KIT_HELD: '', CI_KIT_RESTORED: restored, CI_KIT_SAVE_KEY: 'k' });
  assert.deepEqual(s.outputs(), {});
  assert.equal(s.summary(), line);
});

test('a seed copy whose restore brought nothing, did not finish or had no key runs; the gate\'s own job always runs', (t) => {
  const ready = (over) => {
    const s = sandbox(t);
    mkdirSync(s.dir, { recursive: true });
    const r = s.run(step(READY).run, {
      CI_KIT_CACHE_DIR: s.dir, CI_KIT_GATE: 'gpu', CI_KIT_JOB: 'gpu (seed 2/3)', CI_KIT_SEED: '2', CI_KIT_TIMEOUT: '30', CI_KIT_CLOCK: String(now()),
      CI_KIT_PREFIX: 'p', CI_KIT_RESTORE: 'success', CI_KIT_RESTORED: '', ...over,
    });
    return { outputs: s.outputs(), summary: s.summary(), stdout: r.stdout };
  };
  const miss = ready({});
  assert.equal(miss.outputs.stop, undefined);
  assert.match(miss.outputs.fingerprint, /^[0-9a-f]{16}$/, 'it fills the class, and saves what it ran');
  const cut = ready({ CI_KIT_RESTORE: 'failure' });
  assert.deepEqual(cut.outputs, { minutes: '30' });
  assert.match(cut.stdout, /did not finish; the gate runs without its cache/);
  assert.deepEqual(ready({ CI_KIT_PREFIX: '', CI_KIT_RESTORE: '' }).outputs, { minutes: '30' }, 'a key that failed: the gate runs without its cache');
  const own = ready({ CI_KIT_JOB: 'gpu', CI_KIT_SEED: '', CI_KIT_RESTORED: 'p-8-1' });
  assert.equal(own.outputs.stop, undefined);
  assert.match(own.outputs.fingerprint, /^[0-9a-f]{16}$/, 'the gate\'s own job refreshes its class\'s entry');
  assert.equal(own.summary, '');
  // As the workflow hands the step its job's fields: the gate's own job's seed is null, which reads as ''.
  assert.equal(step(READY).env.CI_KIT_SEED, '${{ matrix.gate.seed }}');
  assert.equal(step(READY).env.CI_KIT_JOB, '${{ matrix.gate.job }}');
  assert.deepEqual([ownJob.seed, seedCopy.seed], [null, 2]);
});

// The note before the run, a run, then the check: what each decides from what the run left.
function cycle(s, { restored = '', before = () => {}, during = () => {} }) {
  mkdirSync(s.dir, { recursive: true });
  before(s.dir);
  const extra = { CI_KIT_CACHE_DIR: s.dir, CI_KIT_GATE: 'gpu', CI_KIT_RESTORED: restored };
  s.run(step(READY).run, { ...extra, CI_KIT_PREFIX: 'p', CI_KIT_RESTORE: 'success', CI_KIT_CLOCK: String(now()), CI_KIT_TIMEOUT: '30' });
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

// The run step as the runner ends it at its timeout: SIGINT, then SIGTERM, to the step's bash alone.
async function cutShort(s, run) {
  const step_ = s.start(step(RUN).run, { CI_KIT_CACHE_DIR: s.dir, CI_KIT_RUN_RECORD: s.record, CI_KIT_RUN: run });
  for (let i = 0; i < 100 && !existsSync(join(s.dir, 'started')); i++) await sleep(100);
  assert.ok(existsSync(join(s.dir, 'started')), 'the run started');
  const exited = once(step_, 'exit');
  step_.kill('SIGINT');
  await sleep(500);
  if (step_.exitCode === null && step_.signalCode === null) step_.kill('SIGTERM');
  await exited;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a run cut short leaves its processes, and the check stops them, one that left the group included', async (t) => {
  const s = sandbox(t);
  mkdirSync(s.dir, { recursive: true });
  s.run(step(READY).run, { CI_KIT_CACHE_DIR: s.dir, CI_KIT_GATE: 'gpu', CI_KIT_PREFIX: 'p', CI_KIT_RESTORE: 'success', CI_KIT_RESTORED: '', CI_KIT_CLOCK: String(now()), CI_KIT_TIMEOUT: '30' });
  const held = s.outputs().fingerprint;
  // A writer in a session of its own (node's detached calls setsid, as GNU timeout makes a group of its own), its pid
  // recorded; the run's shell sleeps on in the recorded group. And a process the run did not start, which is let be.
  const writer = `setInterval(() => require('fs').appendFileSync(process.env.CI_KIT_CACHE_DIR + '/grow', 'x'), 50)`;
  const spawnWriter = `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(writer)}], { detached: true, stdio: 'ignore' });`
    + ` require('fs').writeFileSync(process.env.CI_KIT_CACHE_DIR + '/../writer.pid', String(c.pid)); c.unref();`;
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => bystander.kill('SIGKILL'));
  await cutShort(s, `"${process.execPath}" -e ${JSON.stringify(spawnWriter)}; touch "$CI_KIT_CACHE_DIR/started"; sleep 300`);
  const [pgid] = readFileSync(s.record, 'utf8').trim().split(' ').map(Number);
  const writerPid = Number(readFileSync(join(s.dir, '..', 'writer.pid'), 'utf8'));
  t.after(() => { for (const pid of [-pgid, writerPid]) if (alive(pid)) process.kill(pid, 'SIGKILL'); });
  assert.equal(alive(-pgid), true, 'the step ended, its run did not');
  assert.equal(alive(writerPid), true);
  const r = s.run(step(CHECK).run, { CI_KIT_CACHE_DIR: s.dir, CI_KIT_RUN_RECORD: s.record, CI_KIT_GATE: 'gpu', CI_KIT_HELD: held, CI_KIT_RESTORED: '', CI_KIT_SAVE_KEY: 'k' });
  assert.match(r.stdout, /^ci-kit: stopped what was left of the run$/m);
  assert.equal(alive(-pgid), false);
  assert.equal(alive(writerPid), false, 'the writer that left the group is stopped by its mark');
  assert.equal(alive(bystander.pid), true, 'nothing the run did not start is stopped');
  assert.equal(s.outputs().save, 'true');
  const size = readFileSync(join(s.dir, 'grow')).length;
  await sleep(300);
  assert.equal(readFileSync(join(s.dir, 'grow')).length, size, 'nothing writes the directory once the check has read it');
});

test('the check stops what the run left even with no cache to compare', async (t) => {
  const s = sandbox(t);
  mkdirSync(s.dir, { recursive: true });
  await cutShort(s, 'touch "$CI_KIT_CACHE_DIR/started"; sleep 300');
  const [pgid] = readFileSync(s.record, 'utf8').trim().split(' ').map(Number);
  t.after(() => { if (alive(-pgid)) process.kill(-pgid, 'SIGKILL'); });
  const r = s.run(step(CHECK).run, { CI_KIT_CACHE_DIR: s.dir, CI_KIT_RUN_RECORD: s.record, CI_KIT_GATE: 'gpu', CI_KIT_HELD: '', CI_KIT_RESTORED: '', CI_KIT_SAVE_KEY: 'k' });
  assert.match(r.stdout, /^ci-kit: stopped what was left of the run$/m);
  assert.equal(alive(-pgid), false);
  assert.deepEqual(s.outputs(), {});
  assert.equal(s.summary(), '');
});

test('a run in its own group returns its status and records its group and mark; every other gate\'s run is the plain command', (t) => {
  const s = sandbox(t);
  const r = s.run(step(RUN).run, { CI_KIT_RUN_RECORD: s.record, CI_KIT_RUN: 'echo "$CI_KIT_RUN_MARK"; exit 3' }, 3);
  const [pgid, mark] = readFileSync(s.record, 'utf8').trim().split(' ');
  assert.match(pgid, /^\d+$/);
  assert.equal(r.stdout, `${mark}\n`, 'the run carries its mark');
  rmSync(s.record);
  const plain = s.run(step(RUN).run, { CI_KIT_RUN: 'echo "ran${CI_KIT_RUN_MARK-}"; exit 4' }, 4);
  assert.equal(plain.stdout, 'ran\n');
  assert.ok(!existsSync(s.record));
});
