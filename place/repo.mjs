// What a repo says about its own jobs: its name, and the command it offers for each kind of job in each place.
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { classify } from './classify.mjs';
import { readRegular } from './files.mjs';

export const PLACEMENT_FILE = '.github/ci-kit-placement.yml';
export const PLACES = ['linux', 'mini', 'hosted-mac'];
const LANE_PLACE = { hosted: 'linux', pool: 'linux', mac: 'mini', 'hosted-macos': 'hosted-mac' };

const read = (path) => readRegular(path);
const isMapping = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The worktree holding `cwd` -> { top, name }, read from git's files rather than by starting git. name: owner/repo from
// the origin remote, else the directory's.
export function findRepo(cwd) {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const dot = join(dir, '.git');
    let stat = null;
    try {
      stat = statSync(dot);
    } catch { /* not here */ }
    if (stat) {
      let git = dot;
      if (stat.isFile()) {
        const link = /^gitdir: (.*)$/m.exec(read(dot) ?? '')?.[1];
        git = link ? resolve(dir, link) : dot;
        const common = read(join(git, 'commondir'))?.trim();
        if (common) git = resolve(git, common);
      }
      const origin = /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(read(join(git, 'config')) ?? '')?.[1];
      // plain names only: a URL can carry a token, and the name is logged
      const name = /[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(origin ?? '')?.[1];
      return { top: dir, name: name ?? basename(dirname(git)) };
    }
    if (dirname(dir) === dir) return null;
  }
}

// The repo's names for its tools (.github/ci-kit-placement.yml), all that reading a command needs.
// -> { aliases: { program: tool }, remote: [program] }
export function repoTools(top) {
  const own = top ? load(join(top, PLACEMENT_FILE)) : null;
  return {
    aliases: isMapping(own?.aliases) ? own.aliases : {},
    remote: Array.isArray(own?.remote) ? own.remote.filter((r) => typeof r === 'string') : [],
  };
}

// -> { offers: { kind: { linux, mini, hosted-mac } }, estimates: { kind: { peak_mb, … } } }
// From the repo's gates (.github/ci-kit.yml), each read for the kinds of job it runs, and over them its own words
// (.github/ci-kit-placement.yml, docs/placement.md). A file that cannot be read says nothing.
export function repoWords(top) {
  const words = { offers: {}, estimates: {} };
  if (!top) return words;
  const own = load(join(top, PLACEMENT_FILE));
  const { aliases } = repoTools(top);

  const gates = load(join(top, '.github', 'ci-kit.yml'))?.gates;
  const byKind = {}; // kind -> place -> gate names
  for (const gate of Array.isArray(gates) ? gates : []) {
    const place = LANE_PLACE[gate?.lane ?? 'hosted'];
    if (typeof gate?.run !== 'string' || typeof gate.name !== 'string' || !place) continue;
    for (const kind of new Set(classify(gate.run, { cwd: top, env: {}, toolsAt: () => ({ aliases }) }).map((job) => job.kind))) {
      if (kind.endsWith('-file')) continue; // it runs those files, not the ones the agent has in mind
      ((byKind[kind] ??= {})[place] ??= []).push(gate.name);
    }
  }
  for (const [kind, places] of Object.entries(byKind)) {
    words.offers[kind] = Object.fromEntries(Object.entries(places).map(([place, names]) => [place, gateCommand(names)]));
  }

  for (const [kind, job] of Object.entries(isMapping(own?.jobs) ? own.jobs : {})) {
    if (!isMapping(job)) continue;
    const commands = PLACES.filter((place) => typeof job[place] === 'string' && /^[^\n`]{1,200}$/.test(job[place]));
    if (commands.length > 0) words.offers[kind] = Object.fromEntries(commands.map((place) => [place, job[place]]));
    const estimate = Object.fromEntries(['peak_mb', 'cores', 'seconds'].filter((key) => job[key] > 0).map((key) => [key, job[key]]));
    if (Object.keys(estimate).length > 0) words.estimates[kind] = estimate;
  }
  return words;
}

// A few gates are one suite in parts. Many are separate suites, of which the agent knows the one it needs.
const gateCommand = (names) => `ci-gate --gates ${names.length <= 3 ? names.join(',') : `<one of ${names.join(', ')}>`}`;

// One file of a kind is served by whatever serves the whole of it.
export const offersFor = (words, kind) => words.offers[kind] ?? words.offers[kind.replace(/-file$/, '')] ?? {};

// The parser is loaded for the first file there is: most commands the hook looks at need none of this.
let yaml;
function load(path) {
  const text = read(path);
  if (text === null) return null;
  try {
    yaml ??= createRequire(import.meta.url)('../vendor/yaml/dist/index.js');
    return yaml.parse(text);
  } catch {
    return null;
  }
}
