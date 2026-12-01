// `.github/ci-kit.yml`, version 1 (spec I1): parse, validate fully, and fill defaults.
// Every problem is collected, so one failed plan names them all; each message names the gate and the field.
import { parse } from '../vendor/yaml/dist/index.js';
import { globProblem } from './glob.mjs';

export class ConfigError extends Error {
  constructor(messages) {
    super(messages.join('\n'));
    this.messages = messages;
  }
}

export const LANES = ['hosted', 'hosted-macos', 'pool', 'mac'];
export const PRIVATE_LANES = ['pool', 'mac'];
// A hosted-macos gate's `image:`: GitHub's standard macOS labels. The pattern admits no larger runner (-large,
// -xlarge: billed on a public repo too) and no label a self-hosted machine could carry.
const MACOS_IMAGE_RE = /^(macos-latest|macos-\d+(-intel)?|xcode-\d+)$/;
export const EVENTS = ['pr', 'ci-ref', 'dispatch'];
export const POOL_SIZES = [2, 4, 8, 16];
// What a gate's build_cache may name: the cache backend its job is given a builder and the runtime for.
export const BUILD_CACHES = ['gha'];
// The reusable workflow's own jobs: a gate with one of these names would be indistinguishable from them in checks.
const RESERVED = ['plan', 'verdict'];
const TOP_KEYS = ['version', 'setup', 'gates'];
const SETUP_KEYS = ['node', 'pnpm', 'install', 'fetch_depth', 'apt', 'brew', 'cask', 'script'];
const PACKAGE_RE = {
  apt: /^[a-z0-9][a-z0-9+.-]*$/,
  brew: /^[a-z0-9][a-z0-9@+._-]*(\/[a-z0-9][a-z0-9@+._-]*){0,2}$/,
  cask: /^[a-z0-9][a-z0-9@+._-]*(\/[a-z0-9][a-z0-9@+._-]*){0,2}$/,
};

export const hasDeclaration = (setup) => Boolean(setup.script || setup.apt?.length || setup.brew?.length || setup.cask?.length);
// actions/checkout's depth when setup does not say: the tested commit alone.
export const DEFAULT_FETCH_DEPTH = 1;
const GATE_KEYS = ['name', 'run', 'lane', 'image', 'cpus', 'timeout', 'paths', 'bases', 'on', 'artifacts', 'setup', 'env', 'build_cache', 'cache'];
const CACHE_KEYS = ['key', 'seeds'];
// How many jobs a seed run plans for a cache gate: each lands on whatever runner GitHub gives it, so N draws seed the
// runner classes a key tells apart (docs/adopting.md, "Directory cache"). Bounded, since every copy costs a job.
const MAX_SEEDS = 8;
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
// What cannot be in a branch name (git check-ref-format's main rules), so that a glob copied from paths: is refused
// rather than matching no branch: whitespace, control characters, ~ ^ : ? * [ \, "..", "@{", "//", a leading or
// trailing "/" or ".", a leading "-", a segment starting with "." or ending in ".lock".
const branchProblem = (b) => /[\s\x00-\x1f\x7f~^:?*[\\]/.test(b) || b.includes('..') || b.includes('@{') || b.includes('//')
  || /^[-/.]|[/.]$/.test(b) || b.split('/').some((seg) => seg.startsWith('.') || seg.endsWith('.lock')) || b === '@';
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// The kit sets CI_KIT_BASE, CI_KIT_HEAD, CI_KIT_RUN... in gate steps; a gate's env must not shadow or be shadowed by them.
const KIT_ENV_RE = /^CI_KIT_/;

const isMapping = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStringList = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string' && s !== '');

function unknownKeys(obj, allowed, where, errors) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) errors.push(`${where}unknown key "${key}" (allowed: ${allowed.join(', ')})`);
  }
}

function readSetup(raw, errors) {
  const setup = { node: '', pnpm: false, install: '', fetch_depth: DEFAULT_FETCH_DEPTH, apt: [], brew: [], cask: [], script: '' };
  if (raw === undefined || raw === null) return setup;
  if (!isMapping(raw)) {
    errors.push('setup: must be a mapping');
    return setup;
  }
  unknownKeys(raw, SETUP_KEYS, 'setup: ', errors);
  if (raw.node !== undefined) {
    if (typeof raw.node === 'string' && raw.node !== '') setup.node = raw.node;
    else errors.push('setup.node: must be a string (quote it: node: "24")');
  }
  if (raw.pnpm !== undefined) {
    if (typeof raw.pnpm === 'boolean') setup.pnpm = raw.pnpm;
    else errors.push('setup.pnpm: must be true or false');
  }
  if (raw.install !== undefined) {
    if (typeof raw.install === 'string') setup.install = raw.install;
    else errors.push('setup.install: must be a string');
  }
  if (raw.fetch_depth !== undefined) {
    if (Number.isInteger(raw.fetch_depth) && raw.fetch_depth >= 0) setup.fetch_depth = raw.fetch_depth;
    else errors.push('setup.fetch_depth: must be a whole number of commits, 0 for full history');
  }
  for (const key of ['apt', 'brew', 'cask']) {
    if (raw[key] === undefined) continue;
    if (!isStringList(raw[key])) errors.push(`setup.${key}: must be a list of package names`);
    else if (raw[key].some((name) => !PACKAGE_RE[key].test(name))) {
      errors.push(`setup.${key}: invalid package name (names only, no version pins): ${raw[key].filter((name) => !PACKAGE_RE[key].test(name)).join(', ')}`);
    } else setup[key] = raw[key];
  }
  if (raw.script !== undefined) {
    if (typeof raw.script !== 'string' || raw.script.trim() === '' || raw.script.startsWith('/')
        || raw.script.includes('\\') || raw.script.includes('\0') || raw.script.split('/').includes('..')) {
      errors.push('setup.script: must be a relative POSIX path with no .. segment');
    } else setup.script = raw.script;
  }
  return setup;
}

function readGate(raw, index, seen, isPrivate, errors) {
  if (!isMapping(raw)) {
    errors.push(`gates[${index}]: must be a mapping`);
    return null;
  }
  const label = typeof raw.name === 'string' ? `gate "${raw.name}": ` : `gates[${index}]: `;
  const err = (msg) => errors.push(label + msg);
  unknownKeys(raw, GATE_KEYS, label, errors);

  if (raw.name === undefined) err('name: required');
  else if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) err('name: must match [a-z0-9][a-z0-9-]*');
  else if (RESERVED.includes(raw.name)) err(`name: "${raw.name}" is reserved for the workflow's own job`);
  else if (seen.has(raw.name)) err('name: duplicate');
  else seen.add(raw.name);

  if (raw.run === undefined) err('run: required');
  else if (typeof raw.run !== 'string' || raw.run.trim() === '') err('run: must be a non-empty string');

  let lane = 'hosted';
  if (raw.lane !== undefined) {
    if (LANES.includes(raw.lane)) lane = raw.lane;
    else err(`lane: must be one of ${LANES.join(', ')}`);
  }
  if (PRIVATE_LANES.includes(lane) && !isPrivate) {
    errors.push(`lane "${lane}" is for private repos only (gate "${raw.name}")`);
  }

  let cpus = lane === 'pool' ? 4 : null;
  if (raw.cpus !== undefined) {
    if (lane !== 'pool') err('cpus: only for lane pool');
    else if (POOL_SIZES.includes(raw.cpus)) cpus = raw.cpus;
    else err(`cpus: must be one of ${POOL_SIZES.join(', ')}`);
  }

  let image = null;
  if (raw.image !== undefined) {
    if (lane !== 'hosted-macos') err('image: only for lane hosted-macos');
    else if (typeof raw.image === 'string' && MACOS_IMAGE_RE.test(raw.image)) image = raw.image;
    else err('image: must be macos-latest, macos-<N>, macos-<N>-intel or xcode-<N>');
  }

  let timeout = 30;
  if (raw.timeout !== undefined) {
    if (Number.isInteger(raw.timeout) && raw.timeout >= 1 && raw.timeout <= 360) timeout = raw.timeout;
    else err('timeout: must be a whole number of minutes from 1 to 360');
  }

  let paths = [];
  if (raw.paths !== undefined) {
    if (!isStringList(raw.paths)) err('paths: must be a list of strings');
    else {
      paths = raw.paths;
      raw.paths.forEach((p, i) => {
        const problem = globProblem(p);
        if (problem) err(`paths[${i}]: "${p}" ${problem}`);
      });
    }
  }

  // Exact branch names (no globs): on a pull request, the gate runs only when the PR's base is one of them.
  let bases = null;
  if (raw.bases !== undefined) {
    if (!isStringList(raw.bases) || raw.bases.length === 0) err('bases: must be a non-empty list of branch names');
    else {
      const bad = raw.bases.filter(branchProblem);
      if (bad.length > 0) err(`bases: not a branch name (exact names, no globs): ${bad.join(', ')}`);
      else bases = raw.bases;
    }
  }

  let on = [...EVENTS];
  if (raw.on !== undefined) {
    if (!Array.isArray(raw.on)) err('on: must be a list');
    else if (raw.on.length === 0) err(`on: must list at least one of ${EVENTS.join(', ')}`);
    else {
      const bad = raw.on.filter((e) => !EVENTS.includes(e));
      for (const e of bad) err(`on: "${e}" is not one of ${EVENTS.join(', ')}`);
      if (bad.length === 0) on = EVENTS.filter((e) => raw.on.includes(e));
    }
  }

  let artifacts = [];
  if (raw.artifacts !== undefined) {
    if (isStringList(raw.artifacts)) artifacts = raw.artifacts;
    else err('artifacts: must be a list of strings');
  }

  let setup = true;
  if (raw.setup !== undefined) {
    if (typeof raw.setup === 'boolean') setup = raw.setup;
    else err('setup: must be true or false');
  }

  // Per gate, not in the shared setup: it hands the job the cache service's token, which no other gate should hold.
  // Hosted only: a pool job's container has no Docker daemon, and GitHub's macOS runners have no Docker.
  let buildCache = null;
  if (raw.build_cache !== undefined) {
    if (!BUILD_CACHES.includes(raw.build_cache)) err(`build_cache: must be one of ${BUILD_CACHES.join(', ')}`);
    else if (lane !== 'hosted') err('build_cache: only for lane hosted');
    else buildCache = raw.build_cache;
  }

  // A directory kept across runs in the Actions cache, under an entry the key command's output names (docs/adopting.md,
  // "Directory cache"). Every lane: each reaches the cache service.
  let cache = null;
  if (raw.cache !== undefined) {
    if (!isMapping(raw.cache)) err('cache: must be a mapping with a key command (cache: {key: "<command>"})');
    else {
      unknownKeys(raw.cache, CACHE_KEYS, `${label}cache: `, errors);
      if (raw.cache.key === undefined) err('cache.key: required, a shell command whose output names the cache entry');
      else if (typeof raw.cache.key !== 'string' || raw.cache.key.trim() === '') err('cache.key: must be a non-empty string');
      else cache = { key: raw.cache.key, seeds: 1 };
      if (raw.cache.seeds !== undefined) {
        if (!Number.isInteger(raw.cache.seeds) || raw.cache.seeds < 1 || raw.cache.seeds > MAX_SEEDS) {
          err(`cache.seeds: must be a whole number of jobs from 1 to ${MAX_SEEDS}`);
        } else if (cache) cache.seeds = raw.cache.seeds;
      }
    }
  }

  const env = {};
  if (raw.env !== undefined) {
    if (!isMapping(raw.env)) err('env: must be a mapping of names to strings');
    else {
      for (const [key, value] of Object.entries(raw.env)) {
        if (!ENV_NAME_RE.test(key)) err(`env: "${key}" is not a valid variable name`);
        else if (KIT_ENV_RE.test(key)) err(`env: "${key}" is reserved: the kit sets CI_KIT_* variables`);
        else if (typeof value !== 'string') err(`env.${key}: must be a string (quote it)`);
        else env[key] = value;
      }
    }
  }

  return { name: raw.name, run: raw.run, lane, image, cpus, timeout, paths, bases, on, artifacts, setup, env, build_cache: buildCache, cache };
}

// `isPrivate` is the repo's visibility (the event payload's repository.private): pool and mac lanes are private-only.
export function parseConfig(text, { isPrivate }) {
  let raw;
  try {
    raw = parse(text);
  } catch (e) {
    throw new ConfigError([`.github/ci-kit.yml is not valid YAML: ${e.message.split('\n')[0]}`]);
  }
  if (!isMapping(raw)) throw new ConfigError(['the config must be a mapping with version and gates']);

  const errors = [];
  unknownKeys(raw, TOP_KEYS, '', errors);
  if (raw.version !== 1) errors.push('version: must be 1');
  const setup = readSetup(raw.setup, errors);

  const gates = [];
  if (hasDeclaration(setup) && (raw.gates === undefined || (Array.isArray(raw.gates) && raw.gates.length === 0))) {
    // A repository with its own workflow may use this file only for its environment.
  } else if (!Array.isArray(raw.gates) || raw.gates.length === 0) {
    errors.push('gates: required, a non-empty list');
  } else {
    const seen = new Set();
    raw.gates.forEach((g, i) => {
      const gate = readGate(g, i, seen, isPrivate, errors);
      if (gate) gates.push(gate);
    });
  }

  if (errors.length > 0) throw new ConfigError(errors);
  return { version: 1, setup, gates };
}
