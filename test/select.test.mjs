import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig } from '../plan/config.mjs';
import { selectGates, trailerGates, planOutput } from '../plan/select.mjs';
import { ConfigError } from '../plan/config.mjs';

const config = parseConfig(`
version: 1
setup: {node: "24", install: npm ci}
gates:
  - name: unit
    run: npm test
    paths: ["src/**", "test/**"]
  - name: docs
    run: npm run docs
    paths: ["docs/**"]
  - name: lint
    run: npm run lint
  - name: nightly
    run: npm run slow
    on: [dispatch]
  - name: big
    run: npm run big
    lane: pool
    cpus: 8
    on: [pr, ci-ref]
`, { isPrivate: true });

const names = (gates) => gates.map((g) => g.name);

test('an explicit list wins over paths and on', () => {
  const sel = selectGates(config, { event: 'pr', explicit: ['docs', 'nightly'], changedFiles: ['src/a.js'] });
  assert.deepEqual(names(sel), ['docs', 'nightly']);
});

test('an explicit list keeps config order and drops duplicates', () => {
  const sel = selectGates(config, { event: 'ci-ref', explicit: ['lint', 'unit', 'lint'], changedFiles: [] });
  assert.deepEqual(names(sel), ['unit', 'lint']);
});

test('an unknown name in an explicit list is a config error', () => {
  assert.throws(
    () => selectGates(config, { event: 'ci-ref', explicit: ['unit', 'nope'], explicitSource: 'CI-Gates', changedFiles: [] }),
    (e) => e instanceof ConfigError && e.messages[0] === 'unknown gate "nope" in CI-Gates (known: unit, docs, lint, nightly, big)',
  );
});

test('on a PR, a gate with paths runs only when a changed file matches', () => {
  assert.deepEqual(names(selectGates(config, { event: 'pr', changedFiles: ['src/x.js'] })), ['unit', 'lint', 'big']);
  assert.deepEqual(names(selectGates(config, { event: 'pr', changedFiles: ['docs/a.md'] })), ['docs', 'lint', 'big']);
  assert.deepEqual(names(selectGates(config, { event: 'pr', changedFiles: [] })), ['lint', 'big']);
});

test('on: filtering drops gates not listening for the event', () => {
  assert.deepEqual(names(selectGates(config, { event: 'dispatch', changedFiles: [] })), ['unit', 'docs', 'lint', 'nightly']);
});

test('a dispatch ignores changes', () => {
  assert.deepEqual(names(selectGates(config, { event: 'dispatch', changedFiles: ['README.md'] })), ['unit', 'docs', 'lint', 'nightly']);
});

test('an empty selection is possible', () => {
  const only = parseConfig('version: 1\ngates:\n  - {name: a, run: x, paths: ["a/**"]}\n', { isPrivate: false });
  assert.deepEqual(selectGates(only, { event: 'ci-ref', changedFiles: ['b/c'] }), []);
});

test('trailerGates reads the CI-Gates trailer from the last paragraph', () => {
  assert.deepEqual(trailerGates('ci-gate 0123456789ab\n\nCI-Gates: unit, lint\n'), ['unit', 'lint']);
  assert.deepEqual(trailerGates('ci-gate 0123456789ab\n\nci-gates: unit\n'), ['unit']);
  assert.equal(trailerGates('ci-gate 0123456789ab\n'), null);
  assert.equal(trailerGates('subject\n\nCI-Gates: unit\n\nlater paragraph\n'), null);
  assert.equal(trailerGates(''), null);
});

test('planOutput shapes I3: runs_on per lane, setup resolved, pool flag', () => {
  const out = planOutput(config, selectGates(config, { event: 'ci-ref', explicit: ['unit', 'big'] }));
  assert.deepEqual(out, {
    gates: [
      {
        name: 'unit', job: 'unit', seed: null, run: 'npm test', runs_on: ['ubuntu-latest'], timeout: 30, job_timeout: 30,
        setup: { node: '24', pnpm: false, install: 'npm ci', fetch_depth: 1, apt: [], brew: [], cask: [], script: '' }, artifacts: [], env: {}, build_cache: null, cache: null,
      },
      {
        name: 'big', job: 'big', seed: null, run: 'npm run big', runs_on: ['self-hosted', 'ci-kit-pool', 'cpus-8'], timeout: 30, job_timeout: 30,
        setup: { node: '24', pnpm: false, install: 'npm ci', fetch_depth: 1, apt: [], brew: [], cask: [], script: '' }, artifacts: [], env: {}, build_cache: null, cache: null,
      },
    ],
    selected: ['unit', 'big'],
    pool: true,
    pool_fallback: [],
    note: '',
    cache_write: false,
    apt_cache: '',
    apt_warm: [],
    apt_warm_images: [],
  });
});

test('planOutput maps hosted-macos and mac lanes, and setup: false', () => {
  const c = parseConfig(`
version: 1
setup: {node: "22", fetch_depth: 0}
gates:
  - {name: m, run: x, lane: hosted-macos}
  - {name: e, run: y, lane: mac, setup: false}
  - {name: s, run: z, lane: hosted-macos, image: xcode-27}
`, { isPrivate: true });
  const out = planOutput(c, c.gates);
  assert.deepEqual(out.gates.map((g) => g.runs_on), [['macos-latest'], ['self-hosted', 'macOS', 'ARM64', 'ci-kit-mac'], ['xcode-27']]);
  assert.deepEqual(out.gates[0].setup, { node: '22', pnpm: false, install: '', fetch_depth: 0, apt: [], brew: [], cask: [], script: '' });
  // setup: false skips the whole shared setup, fetch_depth with it (I1): the gate checks out at the default depth.
  assert.deepEqual(out.gates[1].setup, { node: '', pnpm: false, install: '', fetch_depth: 1, apt: [], brew: [], cask: [], script: '' });
  assert.equal(out.pool, false);
});

test('planOutput carries a gate\'s build_cache, with or without the shared setup', () => {
  const c = parseConfig(`
version: 1
setup: {node: "22"}
gates:
  - {name: img, run: x, build_cache: gha}
  - {name: bare, run: y, setup: false, build_cache: gha}
  - {name: plain, run: z}
`, { isPrivate: false });
  assert.deepEqual(planOutput(c, c.gates).gates.map((g) => g.build_cache), ['gha', 'gha', null]);
});

test('a schedule selects every build_cache gate, whatever its paths and on, and no other', () => {
  const c = parseConfig(`
version: 1
gates:
  - {name: img, run: x, build_cache: gha, paths: ["img/**"]}
  - {name: unit, run: y}
  - {name: pr-only, run: z, build_cache: gha, on: [pr]}
`, { isPrivate: false });
  assert.deepEqual(names(selectGates(c, { event: 'schedule' })), ['img', 'pr-only']);
  assert.deepEqual(selectGates(config, { event: 'schedule' }), []);
});

test('a push selects the build_cache gates whose paths it changed, whatever their on, and no other', () => {
  const c = parseConfig(`
version: 1
gates:
  - {name: img, run: x, build_cache: gha, paths: ["img/**"], on: [dispatch]}
  - {name: other, run: x, build_cache: gha, paths: ["other/**"]}
  - {name: any, run: x, build_cache: gha}
  - {name: unit, run: y, paths: ["img/**"]}
`, { isPrivate: false });
  assert.deepEqual(names(selectGates(c, { event: 'push', changedFiles: ['img/Dockerfile'] })), ['img', 'any']);
  assert.deepEqual(names(selectGates(c, { event: 'push', changedFiles: ['README.md'] })), ['any']);
  assert.deepEqual(selectGates(config, { event: 'push', changedFiles: ['src/a.js', 'docs/b.md'] }), []);
});

// The directory cache (docs/adopting.md, "Directory cache"): the key command rides with the gate, and its job outlasts
// the gate's timeout by the save's 10 minutes, within GitHub's 360-minute job bound.
test('planOutput carries a gate\'s cache and gives its job the save\'s margin past its timeout', () => {
  const c = parseConfig(`
version: 1
gates:
  - {name: gpu, run: x, cache: {key: uname -m}}
  - {name: long, run: x, timeout: 355, cache: {key: uname -m}}
  - {name: max, run: x, timeout: 360, cache: {key: uname -m}}
  - {name: bare, run: x, setup: false, timeout: 15, cache: {key: uname -m}}
  - {name: plain, run: y, timeout: 360}
`, { isPrivate: false });
  const out = planOutput(c, c.gates);
  assert.deepEqual(out.gates.map((g) => [g.name, g.timeout, g.job_timeout, g.cache]), [
    ['gpu', 30, 40, { key: 'uname -m', seeds: 1 }],
    ['long', 350, 360, { key: 'uname -m', seeds: 1 }],
    ['max', 350, 360, { key: 'uname -m', seeds: 1 }],
    ['bare', 15, 25, { key: 'uname -m', seeds: 1 }],
    ['plain', 360, 360, null],
  ]);
});

test('a pool cache gate moved by poolFallback gets the margin past its doubled timeout', () => {
  const c = parseConfig(`
version: 1
gates:
  - {name: gpu, run: x, lane: pool, timeout: 45, cache: {key: uname -m}}
  - {name: long, run: x, lane: pool, timeout: 200, cache: {key: uname -m}}
`, { isPrivate: true });
  assert.deepEqual(planOutput(c, c.gates).gates.map((g) => [g.timeout, g.job_timeout]), [[45, 55], [200, 210]]);
  assert.deepEqual(planOutput(c, c.gates, { poolFallback: true }).gates.map((g) => [g.timeout, g.job_timeout]), [[90, 100], [350, 360]]);
});

test('the seeds select the cache gates as they do the build_cache gates', () => {
  const c = parseConfig(`
version: 1
gates:
  - {name: gpu, run: x, cache: {key: uname -m}, paths: ["shaders/**"], on: [pr]}
  - {name: img, run: x, build_cache: gha, paths: ["img/**"]}
  - {name: any, run: x, cache: {key: uname -m}}
  - {name: unit, run: y, paths: ["shaders/**"]}
`, { isPrivate: false });
  assert.deepEqual(names(selectGates(c, { event: 'schedule' })), ['gpu', 'img', 'any']);
  assert.deepEqual(names(selectGates(c, { event: 'push', changedFiles: ['shaders/a.wgsl'] })), ['gpu', 'any']);
  assert.deepEqual(names(selectGates(c, { event: 'push', changedFiles: ['img/Dockerfile'] })), ['img', 'any']);
  assert.deepEqual(names(selectGates(c, { event: 'push', changedFiles: ['README.md'] })), ['any']);
});

// A seed run gives a cache gate with seeds: N that many jobs, each on whatever runner GitHub gives it; every other run
// gives it one, as it does every gate.
test('planOutput gives a cache gate its seeds on a seed run only, each a job of the gate\'s own name', () => {
  const c = parseConfig(`
version: 1
gates:
  - {name: gpu, run: x, timeout: 20, cache: {key: uname -m, seeds: 3}, artifacts: [out/**]}
  - {name: one, run: x, cache: {key: uname -m}}
  - {name: img, run: x, build_cache: gha}
`, { isPrivate: false });
  const jobs = (out) => out.gates.map((g) => [g.name, g.job, g.seed]);
  const seed = planOutput(c, c.gates, { seeding: true });
  assert.deepEqual(jobs(seed), [
    ['gpu', 'gpu', null],
    ['gpu', 'gpu (seed 2/3)', 2],
    ['gpu', 'gpu (seed 3/3)', 3],
    ['one', 'one', null],
    ['img', 'img', null],
  ]);
  // A copy is the gate's job in all but its name and number.
  const { job, seed: k, ...copy } = seed.gates[2];
  const { job: _, seed: __, ...own } = seed.gates[0];
  assert.deepEqual(copy, own);
  assert.equal(own.job_timeout, 30);
  // The run is told each gate once.
  assert.deepEqual(seed.selected, ['gpu', 'one', 'img']);
  assert.deepEqual(jobs(planOutput(c, c.gates)), [['gpu', 'gpu', null], ['one', 'one', null], ['img', 'img', null]]);
});

test('planOutput says whether the build cache is written', () => {
  assert.equal(planOutput(config, [], { cacheWrite: true }).cache_write, true);
  assert.equal(planOutput(config, []).cache_write, false);
});

test('planOutput of an empty selection says so', () => {
  assert.deepEqual(planOutput(config, []), { gates: [], selected: [], pool: false, pool_fallback: [], note: 'no gates selected', cache_write: false, apt_cache: '', apt_warm: [], apt_warm_images: [] });
});

// The package cache (docs/adopting.md, "Package cache"): its key names the declared apt set, whatever the order or
// repeats, and the warm job runs only where its entry would be served to every ref and some job reads it.
test('planOutput names the declared apt set for the package cache key', () => {
  const plan = (apt, gates = '[{name: a, run: x}]') => planOutput(parseConfig(`version: 1\nsetup: {apt: ${apt}}\ngates: ${gates}`, { isPrivate: true }), []);
  const key = plan('[zsh, cowsay]').apt_cache;
  assert.match(key, /^[a-f0-9]{16}$/);
  assert.equal(plan('[cowsay, zsh, zsh]').apt_cache, key);
  assert.notEqual(plan('[cowsay]').apt_cache, key);
  assert.equal(plan('[]').apt_cache, '');
  assert.equal(planOutput(config, []).apt_cache, '');
});

test('planOutput warms the package cache on the default branch for a hosted gate with the shared setup', () => {
  const warm = (gates, cacheWrite = true) => {
    const c = parseConfig(`version: 1\nsetup: {apt: [zsh, cowsay, zsh]}\ngates: ${gates}`, { isPrivate: true });
    const { apt_warm: apt, apt_warm_images: images } = planOutput(c, [], { cacheWrite });
    return { apt, images };
  };
  // The default: once, on the hosted lane's runner, whatever the number of hosted gates.
  assert.deepEqual(warm('[{name: a, run: x}, {name: b, run: y}]'), { apt: ['cowsay', 'zsh'], images: ['ubuntu-latest'] });
  const none = { apt: [], images: [] };
  assert.deepEqual(warm('[{name: a, run: x}]', false), none, 'another ref writes what only that ref reads');
  assert.deepEqual(warm('[{name: a, run: x, setup: false}]'), none, 'no job applies the packages');
  assert.deepEqual(warm('[{name: a, run: x, lane: pool}, {name: b, run: x, lane: mac}, {name: c, run: x, lane: hosted-macos}]'), none,
    'self-hosted lanes bake their packages, and macOS installs no apt');
  const { apt_warm: apt, apt_warm_images: images } = planOutput(config, [], { cacheWrite: true });
  assert.deepEqual({ apt, images }, none, 'no apt declared');
});

// The key names the image's release (gates.yml), so the warm job runs on each image a reader runs on: an entry saved on
// another is never read, and the set may not resolve there.
test('planOutput warms the package cache on each image its readers run on', () => {
  const c = parseConfig(`
version: 1
setup: {apt: [zsh]}
gates:
  - {name: a, run: x}
  - {name: b, run: x, setup: false}
  - {name: c, run: x, lane: hosted-macos, image: xcode-27}
`, { isPrivate: true });
  const images = (gates) => planOutput({ ...c, gates }, [], { cacheWrite: true }).apt_warm_images;
  const [a, b, mac] = c.gates;
  // A hosted gate with an image of its own is read there (the config admits image: on hosted-macos alone, so these set
  // it on the parsed gate, as the outage switch does), and each image is listed once, sorted.
  assert.deepEqual(images([{ ...a, image: 'ubuntu-24.04-arm' }, a, { ...a, name: 'a2', image: 'ubuntu-24.04-arm' }]), ['ubuntu-24.04-arm', 'ubuntu-latest']);
  assert.deepEqual(images([{ ...a, image: 'ubuntu-22.04' }, mac]), ['ubuntu-22.04'], 'only the hosted Linux lane reads the cache');
  // A gate without the shared setup reads nothing, whatever image it names.
  assert.deepEqual(images([a, { ...b, image: 'ubuntu-22.04' }]), ['ubuntu-latest']);
  // The selection does not narrow it: the default branch's entries serve every ref's runs.
  assert.deepEqual(planOutput({ ...c, gates: [{ ...a, image: 'ubuntu-22.04' }, a] }, [a], { cacheWrite: true }).apt_warm_images, ['ubuntu-22.04', 'ubuntu-latest']);
});

// The outage switch (docs/adopting.md, "When the pool is down"): a pool gate planned as a hosted one.
test('poolFallback plans every pool gate as a hosted gate, its timeout doubled, and leaves the pool flag off', () => {
  const c = parseConfig(`
version: 1
setup: {node: "24", apt: [zsh]}
gates:
  - {name: big, run: x, lane: pool, cpus: 8, timeout: 45}
  - {name: long, run: x, lane: pool, timeout: 200}
  - {name: bare, run: x, lane: pool, setup: false}
  - {name: unit, run: y}
  - {name: mac, run: z, lane: mac}
`, { isPrivate: true });
  const off = planOutput(c, c.gates);
  const on = planOutput(c, c.gates, { poolFallback: true });
  assert.deepEqual(on.gates.map((g) => [g.name, g.runs_on, g.timeout]), [
    ['big', ['ubuntu-24.04'], 90],
    ['long', ['ubuntu-24.04'], 360],
    ['bare', ['ubuntu-24.04'], 60],
    ['unit', ['ubuntu-latest'], 30],
    ['mac', ['self-hosted', 'macOS', 'ARM64', 'ci-kit-mac'], 30],
  ]);
  // Every other field is the gate's own, as a hosted gate's would be.
  for (const [i, g] of on.gates.entries()) {
    const others = (gate) => ({ ...gate, runs_on: null, timeout: null, job_timeout: null });
    assert.deepEqual(others(g), others(off.gates[i]));
  }
  assert.equal(on.pool, false);
  assert.deepEqual(on.pool_fallback, ['big', 'long', 'bare']);
  assert.equal(off.pool, true);
  assert.deepEqual(off.pool_fallback, []);
  // Only the selected gates are named; the flag stays on for none.
  assert.deepEqual(planOutput(c, [c.gates[3]], { poolFallback: true }).pool_fallback, []);
});

test('poolFallback counts a moved pool gate as a hosted reader of the package cache, on the image it moved to', () => {
  const c = parseConfig('version: 1\nsetup: {apt: [zsh]}\ngates: [{name: a, run: x, lane: pool}]', { isPrivate: true });
  assert.deepEqual(planOutput(c, [], { cacheWrite: true }).apt_warm, []);
  assert.deepEqual(planOutput(c, [], { cacheWrite: true }).apt_warm_images, []);
  const moved = planOutput(c, c.gates, { cacheWrite: true, poolFallback: true });
  assert.deepEqual(moved.apt_warm, ['zsh']);
  // Warmed where the moved gate runs, not on ubuntu-latest, whose release the set was not written for.
  assert.deepEqual(moved.apt_warm_images, ['ubuntu-24.04']);
  assert.deepEqual(moved.apt_warm_images, moved.gates[0].runs_on);
  // Beside a plain hosted gate, both images; off the default branch, neither.
  const mixed = parseConfig('version: 1\nsetup: {apt: [zsh]}\ngates: [{name: a, run: x, lane: pool}, {name: b, run: x}]', { isPrivate: true });
  assert.deepEqual(planOutput(mixed, [], { cacheWrite: true, poolFallback: true }).apt_warm_images, ['ubuntu-24.04', 'ubuntu-latest']);
  assert.deepEqual(planOutput(mixed, [], { cacheWrite: true }).apt_warm_images, ['ubuntu-latest']);
  assert.deepEqual(planOutput(mixed, [], { poolFallback: true }).apt_warm_images, []);
});

test('bases: on a PR, a gate runs only into a listed base branch, by exact name', () => {
  const c = parseConfig(`
version: 1
gates:
  - {name: mac, run: x, lane: hosted-macos, bases: [main, release]}
  - {name: docs, run: y, paths: ["docs/**"], bases: [main]}
  - {name: unit, run: z}
`, { isPrivate: false });
  assert.deepEqual(names(selectGates(c, { event: 'pr', changedFiles: ['docs/a.md'], base: 'main' })), ['mac', 'docs', 'unit']);
  assert.deepEqual(names(selectGates(c, { event: 'pr', changedFiles: ['docs/a.md'], base: 'release' })), ['mac', 'unit']);
  assert.deepEqual(names(selectGates(c, { event: 'pr', changedFiles: ['docs/a.md'], base: 'feature/x' })), ['unit']);
  assert.deepEqual(names(selectGates(c, { event: 'pr', changedFiles: ['docs/a.md'], base: 'mai' })), ['unit']);
  // paths still applies on a listed base.
  assert.deepEqual(names(selectGates(c, { event: 'pr', changedFiles: ['src/a.js'], base: 'main' })), ['mac', 'unit']);
});

test('bases does not filter a ci/** ref, a dispatch, an explicit list or a build cache seed', () => {
  const c = parseConfig(`
version: 1
gates:
  - {name: mac, run: x, lane: hosted-macos, bases: [main]}
  - {name: img, run: y, build_cache: gha, bases: [main]}
`, { isPrivate: false });
  assert.deepEqual(names(selectGates(c, { event: 'ci-ref', changedFiles: ['a'], base: 'other' })), ['mac', 'img']);
  assert.deepEqual(names(selectGates(c, { event: 'dispatch', base: 'other' })), ['mac', 'img']);
  assert.deepEqual(names(selectGates(c, { event: 'ci-ref', explicit: ['mac'] })), ['mac']);
  assert.deepEqual(names(selectGates(c, { event: 'schedule' })), ['img']);
  assert.deepEqual(names(selectGates(c, { event: 'push', changedFiles: ['a'] })), ['img']);
});
