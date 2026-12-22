// place/decide.mjs: where a job runs, over machine readings that include the ones of 2026-12-22 (docs/placement.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advice, decide, explain } from '../../place/decide.mjs';
import { estimateFor, KINDS, LIMITS } from '../../place/estimate.mjs';

const machine = (available_mb, decompress_mb_s, load, swapout_mb_s = 0) => ({ available_mb, decompress_mb_s, swapout_mb_s, load, cores: 10 });
const calm = machine(9000, 20, 6);
const est = (kind) => estimateFor(kind, 'o/r');
const linux = { linux: 'ci-gate --gates static' };
const mac = { mini: 'ci-gate --gates app', 'hosted-mac': 'ci-gate --gates app-hosted' };
const ready = { room: true, code: 'ready' };
const reserved = { room: false, code: 'reserved' };

const table = [
  // what, machine, kind, more, place
  ['a calm Mac: a type check fits', calm, 'typecheck', { offers: linux }, 'here'],
  ['a calm Mac short of memory: it goes to Linux', machine(3000, 20, 6), 'typecheck', { offers: linux }, 'linux'],
  // 2026-12-22, load 144 with 1.3 GB/s of decompression, while macOS reported normal pressure and 46% free
  ['load 144, decompressing 1300 MB/s: a type check', machine(9000, 1300, 144), 'typecheck', { offers: linux }, 'linux'],
  ['load 144, decompressing 1300 MB/s: one test file still runs here', machine(1800, 1300, 144), 'unit-file', { offers: linux }, 'here'],
  ['load 250, decompressing 3500 MB/s: a render nobody else offers waits', machine(9000, 3500, 250), 'render', {}, 'wait'],
  // 300 MB/s went with loads of 23 to 76, slow but working
  ['load 23, decompressing 300 MB/s: a render fits', machine(3000, 300, 23), 'render', {}, 'here'],
  ['load 76, decompressing 300 MB/s: a type check does not', machine(3000, 300, 76), 'typecheck', { offers: linux }, 'linux'],
  ['cores alone can be full', machine(9000, 20, 99.5), 'lint', { offers: linux }, 'linux'],
  ['swapping out is paging too', machine(9000, 20, 6, 400), 'lint', { offers: linux }, 'linux'],
  // where to, when not here
  ['macOS work goes to the mini when it has room', machine(1000, 20, 6), 'app', { offers: mac, mini: ready }, 'mini'],
  ['and to a hosted Mac when the mini is reserved', machine(1000, 20, 6), 'app', { offers: mac, mini: reserved }, 'hosted-mac'],
  ['or was not read', machine(1000, 20, 6), 'app', { offers: mac }, 'hosted-mac'],
  ['a hosted Mac is never chosen where Linux serves', machine(1000, 20, 6), 'unit', { offers: { ...mac, ...linux }, mini: reserved }, 'linux'],
  ['no other place: wait', machine(1000, 20, 6), 'app', { offers: { mini: 'x' }, mini: reserved }, 'wait'],
  ['the agent keeps it here', machine(1000, 1300, 144), 'typecheck', { offers: linux, kept: true }, 'here'],
];
for (const [what, state, kind, more, place] of table) {
  test(what, () => assert.equal(decide({ estimate: est(kind), machine: state, limits: LIMITS, ...more }).place, place));
}

test('jobs already running are charged what they have still to grow, and admitted ones everything', () => {
  const room = (more) => decide({ estimate: est('typecheck'), machine: machine(11_000, 20, 6), limits: LIMITS, ...more }).place;
  const { peak_mb } = KINDS.typecheck;
  assert.equal(room({}), 'here');
  assert.equal(room({ running: [{ mb: peak_mb, peak_mb }] }), 'here'); // its memory is already out of what is available
  assert.equal(room({ running: [{ mb: 0, peak_mb: 6000 }] }), 'wait');
  assert.equal(room({ admitted: [{ peak_mb: 6000 }] }), 'wait');
});

test('a decision is codes and numbers; the words are explain()\'s', () => {
  const at = (state, more) => decide({ estimate: est('app'), machine: state, limits: LIMITS, ...more });
  assert.deepEqual(at(machine(1000, 1300.4, 144.2), { offers: mac, mini: reserved }), {
    place: 'hosted-mac', command: 'ci-gate --gates app-hosted', reason: { code: 'paging', mb_s: 1300, load: 144 }, mini: 'reserved',
  });
  assert.equal(explain(at(machine(1000, 20, 6), { offers: { mini: 'x' } })), 'it can give nothing; the mini was not asked');
  assert.deepEqual(at(machine(1000, 20, 6), { kept: true }).reason, { code: 'memory', budget_mb: 0, others: 0, kept: true });
});

test('the answer names the need, the reason, the place, the command and the way to stay', () => {
  const estimate = est('typecheck');
  const decision = decide({ estimate, machine: machine(1800, 1300, 144), offers: linux, limits: LIMITS });
  const text = advice([{ kind: 'typecheck', estimate, decision }]);
  assert.match(text, /This typecheck job needs about 4\.6 GB for 2 min, and this Mac has no room for it: it is paging \(1300 MB\/s of memory decompression, load 144\)\./);
  assert.match(text, /Run it on a Linux machine: commit first \(on a branch\), since it tests the commit, then `ci-gate --gates static`\./);
  assert.match(text, /# place:here <why>/);
  const wait = advice([{ kind: 'app', estimate: est('app'), decision: decide({ estimate: est('app'), machine: machine(1800, 20, 9), limits: LIMITS }) }]);
  assert.match(wait, /it can give about 800 MB\. The repo offers no other place for it\. Wait/);
});

test('estimates: the seed, the repo\'s figures over it, and three observed jobs over both', () => {
  const now = Date.now();
  const seen = (peak_mb, ago = 0) => ({ repo: 'o/r', kind: 'lint', peak_mb, seconds: 10, cpu_s: 20, at: now - ago });
  const own = { lint: { peak_mb: 2000 } };
  assert.deepEqual(estimateFor('lint', 'o/r', { own, now }), { ...KINDS.lint, peak_mb: 2000, seen: 0 });
  assert.equal(estimateFor('lint', 'o/r', { own, now, observed: [seen(500)] }).peak_mb, 2000);
  assert.equal(estimateFor('lint', 'o/r', { own, now, observed: [seen(5000)] }).peak_mb, 5000);
  assert.deepEqual(estimateFor('lint', 'o/r', { own, now, observed: [seen(500), seen(700), seen(600)] }), { peak_mb: 700, cores: 2, seconds: 10, seen: 3 });
  const day = 24 * 3600 * 1000;
  assert.equal(estimateFor('lint', 'o/r', { own, now, observed: [seen(1, 20 * day), seen(1, 20 * day), seen(1, 20 * day)] }).seen, 0);
  assert.equal(estimateFor('lint', 'x/y', { now, observed: [seen(1), seen(1), seen(1)] }).seen, 0);
});
