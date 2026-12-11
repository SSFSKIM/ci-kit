// Gate selection (spec §1) and the planner's output (spec I3).
import { ConfigError, DEFAULT_FETCH_DEPTH } from './config.mjs';
import { matchesAny } from './glob.mjs';
import { aptCacheKey } from '../setup/hash.mjs';

const RUNS_ON = {
  hosted: (gate) => [gate.image ?? 'ubuntu-latest'],
  'hosted-macos': (gate) => [gate.image ?? 'macos-latest'],
  pool: (gate) => ['self-hosted', 'ci-kit-pool', `cpus-${gate.cpus}`],
  mac: () => ['self-hosted', 'macOS', 'ARM64', 'ci-kit-mac'],
};
const NO_SETUP = { node: '', pnpm: false, install: '', fetch_depth: DEFAULT_FETCH_DEPTH, apt: [], brew: [], cask: [], script: '' };

export function splitList(text) {
  return text.split(',').map((s) => s.trim()).filter(Boolean);
}

// The `CI-Gates:` trailer (I4): read from the message's last paragraph, as git reads trailers.
export function trailerGates(message) {
  const paragraphs = (message ?? '').trim().split(/\n\s*\n/);
  if (paragraphs.length < 2) return null;
  for (const line of paragraphs.at(-1).split('\n')) {
    const m = /^ci-gates:\s*(.*)$/i.exec(line.trim());
    if (m) return splitList(m[1]);
  }
  return null;
}

// A gate with no paths is touched by every change.
const touched = (gate, changedFiles) => gate.paths.length === 0 || changedFiles.some((f) => matchesAny(f, gate.paths));

// A gate with no bases runs on a pull request into any branch; `base` is the PR's base branch name.
const intoBase = (gate, base) => gate.bases === null || gate.bases.includes(base);

// The gates a seeding run plans: those with a build_cache or a cache, whose entries the default branch holds for every
// ref to read (docs/adopting.md, "Build cache" and "Directory cache").
const seeded = (gate) => Boolean(gate.build_cache || gate.cache);

// event: pr | ci-ref | dispatch, or a cache seed: schedule | push. explicit: a gate list from the dispatch input
// or the trailer, or null. changedFiles: repo-relative paths (ignored for an explicit list, a dispatch and a schedule).
// base: a pull request's base branch, which a gate's bases filters by (on pr only).
export function selectGates(config, { event, explicit = null, explicitSource = 'the gate list', changedFiles = [], base = null }) {
  // The seeding runs, which select by the caches whatever a gate's on. A schedule seeds every gate with a cache, so
  // that the default branch holds each entry; a push to the default branch, those whose paths it changed.
  if (event === 'schedule') return config.gates.filter(seeded);
  if (event === 'push') return config.gates.filter((g) => seeded(g) && touched(g, changedFiles));
  if (explicit && explicit.length > 0) {
    const known = config.gates.map((g) => g.name);
    const unknown = explicit.filter((n) => !known.includes(n));
    if (unknown.length > 0) {
      throw new ConfigError(unknown.map((n) => `unknown gate "${n}" in ${explicitSource} (known: ${known.join(', ')})`));
    }
    return config.gates.filter((g) => explicit.includes(g.name));
  }
  return config.gates.filter((g) => g.on.includes(event) && (event === 'dispatch' || touched(g, changedFiles))
    && (event !== 'pr' || intoBase(g, base)));
}

// The outage switch (docs/adopting.md, "When the pool is down"): with poolFallback, a pool gate is planned as a hosted
// one, its timeout doubled (the hosted box is smaller than the pool's), within GitHub's 360-minute job bound.
// It runs on ubuntu-24.04, the release the pool's job image is built on, not ubuntu-latest: a repository's declared apt
// set is written for the pool's release, and ubuntu-latest moved to 26.04, where postgresql-16 is not to be had. The
// package cache's warm job runs there too (apt_warm_images), so the moved gates read entries of their own release.
const MAX_TIMEOUT = 360;
const FALLBACK_IMAGE = 'ubuntu-24.04';
const fallback = (gate) => ({ ...gate, lane: 'hosted', image: FALLBACK_IMAGE, cpus: null, timeout: Math.min(gate.timeout * 2, MAX_TIMEOUT) });

// A cache gate's job outlasts its timeout by the save's margin (docs/adopting.md, "Directory cache"): the timeout bounds
// the job's work, counted from its first step, and the run step is cut at what is left of it, so the save after a run
// cut short still runs. Within GitHub's 360-minute job bound, which leaves such a gate's work 350 at most.
const SAVE_MINUTES = 10;
const timeouts = (gate) => {
  if (!gate.cache) return { timeout: gate.timeout, job_timeout: gate.timeout };
  const work = Math.min(gate.timeout, MAX_TIMEOUT - SAVE_MINUTES);
  return { timeout: work, job_timeout: work + SAVE_MINUTES };
};

// A gate's jobs: one, named after the gate (`seed` null). On a seed run, a cache gate with `seeds: N` has N, each on
// whatever runner GitHub gives it, so that one run seeds the runner classes its key tells apart (docs/adopting.md,
// "Directory cache"). The first is the gate's own job, which runs as on any seed run and so refreshes its class's
// entry. The copies, `<gate> (seed k/N)` with `seed` k, keep the gate's name, and with it the gate's cache entry and
// its place in CI_KIT_GATES; each stops after its restore when that found an entry of its key (gates.yml).
const withSeeds = (job, n) => [job, ...Array.from({ length: n - 1 }, (_, i) => ({ ...job, job: `${job.name} (seed ${i + 2}/${n})`, seed: i + 2 }))];

// cacheWrite: whether the build_cache gates write the cache as well as read it (plan.mjs decides). It is the package
// cache's rule too: apt_warm, the declared apt set the warm job downloads, is empty off the default branch, and when no
// hosted Linux gate applies the shared setup (self-hosted lanes bake their packages into the image). Those gates are the
// cache's readers, selected or not (the default branch's entries serve every ref), and apt_warm_images is the images
// they run on: the warm job runs once on each, since every key names its image's release (gates.yml), so a gate reads
// only entries saved on its own.
// poolFallback: every pool gate runs as a hosted gate; pool_fallback names the selected ones it moved.
// seeding: the run is a seed (a schedule, or a push to the default branch), which plans a cache gate's seeds.
// selected: the selected gates' names, each once whatever its jobs, which the run is told as CI_KIT_GATES.
export function planOutput(config, selected, { cacheWrite = false, poolFallback = false, seeding = false } = {}) {
  const place = (g) => (poolFallback && g.lane === 'pool' ? fallback(g) : g);
  const placed = selected.map(place);
  const readers = config.gates.map(place).filter((g) => g.lane === 'hosted' && g.setup);
  const warm = cacheWrite && readers.length > 0 && config.setup.apt.length > 0;
  return {
    gates: placed.flatMap((g) => withSeeds({
      name: g.name,
      job: g.name,
      seed: null,
      run: g.run,
      runs_on: RUNS_ON[g.lane](g),
      ...timeouts(g),
      setup: g.setup ? { ...config.setup } : { ...NO_SETUP },
      artifacts: g.artifacts,
      env: g.env,
      build_cache: g.build_cache,
      cache: g.cache,
    }, seeding && g.cache ? g.cache.seeds : 1)),
    selected: placed.map((g) => g.name),
    pool: placed.some((g) => g.lane === 'pool'),
    pool_fallback: poolFallback ? selected.filter((g) => g.lane === 'pool').map((g) => g.name) : [],
    note: selected.length === 0 ? 'no gates selected' : '',
    cache_write: cacheWrite,
    apt_cache: aptCacheKey(config.setup.apt),
    apt_warm: warm ? [...new Set(config.setup.apt)].sort() : [],
    apt_warm_images: warm ? [...new Set(readers.map((g) => RUNS_ON.hosted(g)[0]))].sort() : [],
  };
}
