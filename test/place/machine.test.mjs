// place/machine.mjs and place/watch.mjs: what the machine's own tools say, read; the heavy jobs in a process table; the
// mini's answer; and jobs followed to their end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { heavyJobs, miniRoom, parseVmStat, rates, readMini, readProcesses } from '../../place/machine.mjs';
import { LIMITS } from '../../place/estimate.mjs';
import { openStore } from '../../place/store.mjs';
import { follow, watch, watching } from '../../place/watch.mjs';

const VM = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     4131.
Pages active:                                 443925.
Pages speculative:                              2255.
Pages purgeable:                                  64.
"Translation faults":                   301724058901.
File-backed pages:                            219928.
Decompressions:                          66512631161.
Swapouts:                                  265267339.
`;

const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-kit-place-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('vm_stat: what is available, and rates between two readings', () => {
  const vm = parseVmStat(VM);
  assert.equal(vm.available_mb, Math.round((4131 + 2255 + 64 + 219928 / 2) / 64));
  const before = { ...vm, at: 0 };
  const after = { ...vm, at: 2000, decompressions: vm.decompressions + 64 * 2600, swapouts: vm.swapouts + 64 * 10 };
  assert.deepEqual(rates(before, after), { decompress_mb_s: 1300, swapout_mb_s: 5 });
  assert.throws(() => parseVmStat('no such thing'));
});

const proc = (pid, ppid, mb, ...argv) => ({ pid, ppid, start: 100 + pid, mb, peak_mb: mb * 2, cpu: 1, cwd: '/r', argv });
const table = [
  proc(1, 0, 1, 'launchd'), proc(10, 1, 900, 'claude'), proc(11, 10, 2, '/bin/zsh', '-c', 'cargo build'),
  proc(12, 11, 50, '/x/cargo', 'build'), proc(13, 12, 700, 'rustc', '--crate-name', 'a'), proc(14, 12, 600, 'rustc', '--crate-name', 'b'),
  proc(20, 1, 300, 'node', '/r/node_modules/.bin/vitest', 'run', 'a.test.ts'), proc(21, 20, 10, 'node', '(vitest 1)'),
];

test('a heavy job is its topmost process with everything under it, and knows whose it is', () => {
  const jobs = heavyJobs(table);
  assert.deepEqual(jobs.map(({ pid, kind, mb, peak_mb, cpu }) => ({ pid, kind, mb, peak_mb, cpu })), [
    { pid: 12, kind: 'rust', mb: 1350, peak_mb: 1400, cpu: 3 },
    { pid: 20, kind: 'unit-file', mb: 310, peak_mb: 600, cpu: 2 },
  ]);
  assert.deepEqual(jobs[0].owners, [11, 10, 1]);
});

test('following jobs: the peak over every look, and an end when a look no longer finds one', () => {
  const seen = new Map();
  const [cargo, vitest] = heavyJobs(table);
  assert.deepEqual(follow([cargo, vitest], 1, seen), []);
  assert.deepEqual(follow([{ ...cargo, peak_mb: 5000 }, vitest], 2, seen), []);
  const ended = follow([vitest], 3, seen);
  assert.deepEqual(ended.map(({ pid, peak_mb, last }) => ({ pid, peak_mb, last })), [{ pid: 12, peak_mb: 5000, last: 2 }]);
  assert.deepEqual([...seen.values()].map((job) => job.pid), [20]);
});

test('the watcher records ended jobs, leaves when there are none, and runs alone', async (t) => {
  const store = openStore(temp(t));
  const looks = [table, table, []];
  let clock = 1000;
  const options = { every: 0, idle: 50, note: async () => {}, now: () => (clock += 10), read: async () => looks.shift() ?? [] };
  const first = watch(store, options);
  assert.equal(watching(store), true);
  assert.equal(await watch(store, options), false);
  assert.equal(await first, true);
  assert.equal(watching(store), false);
  assert.deepEqual(store.readLog('observed.jsonl').map(({ kind, peak_mb }) => [kind, peak_mb]), [['rust', 1400], ['unit-file', 600]]);
});

test('the mini: its reservations, its running job and its load each close it; an answer it cannot read does too', () => {
  const says = (quiet, jobs, load) => miniRoom(`quiet=${quiet}\njobs=${jobs}\nload={ ${load} 3.00 3.00 }\ncores=10\n`, LIMITS);
  assert.deepEqual(says('', 0, '4.10'), { room: true, why: 'has room' });
  assert.equal(says('quiet window 2026-12-22T01:00Z 2026-12-22T02:00Z x', 0, '1.00').why, 'is reserved now');
  assert.equal(says('', 1, '1.00').why, 'is running a job');
  assert.equal(says('', 0, '80.00').why, 'is at load 80');
  assert.equal(miniRoom('', LIMITS).room, false);
});

test('the mini\'s state is asked for once a minute at most', async (t) => {
  const store = openStore(temp(t));
  const state = { room: true, why: 'has room' };
  store.writeJson('mini.json', { host: 'mini', at: Date.now(), state });
  assert.deepEqual(await readMini('mini', store, LIMITS), state);
});

test('this Mac\'s own process table', { skip: process.platform !== 'darwin' }, async () => {
  const me = (await readProcesses()).find((p) => p.pid === process.pid);
  assert.equal(me.ppid, process.ppid);
  assert.equal(me.cwd, process.cwd());
  assert.ok(me.argv.length > 1 && me.mb > 10 && me.peak_mb >= me.mb && Math.abs(me.start - (Date.now() / 1000 - process.uptime())) < 5);
});
