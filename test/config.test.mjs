import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig, ConfigError } from '../plan/config.mjs';

const priv = { isPrivate: true };
const pub = { isPrivate: false };

function errorsOf(text, opts = priv) {
  try {
    parseConfig(text, opts);
  } catch (e) {
    if (e instanceof ConfigError) return e.messages;
    throw e;
  }
  assert.fail('expected a ConfigError');
}

test('a minimal config gets every default', () => {
  const c = parseConfig('version: 1\ngates:\n  - name: unit\n    run: npm test\n', pub);
  assert.deepEqual(c.setup, { node: '', pnpm: false, install: '', fetch_depth: 1, apt: [], brew: [], cask: [], script: '' });
  assert.deepEqual(c.gates, [
    {
      name: 'unit', run: 'npm test', lane: 'hosted', image: null, cpus: null, timeout: 30, paths: [], bases: null,
      on: ['pr', 'ci-ref', 'dispatch'], artifacts: [], setup: true, env: {}, build_cache: null, cache: null,
    },
  ]);
});

test('every documented field is read', () => {
  const c = parseConfig(`
version: 1
setup:
  node: "24"
  pnpm: true
  install: pnpm install --frozen-lockfile
  fetch_depth: 0
gates:
  - name: unit
    run: npm test
    lane: pool
    cpus: 8
    timeout: 15
    paths: ["src/**"]
    bases: [main, release]
    on: [pr, ci-ref]
    artifacts: ["test-results/**"]
    setup: false
    env: {FOO: bar}
`, priv);
  assert.deepEqual(c.setup, { node: '24', pnpm: true, install: 'pnpm install --frozen-lockfile', fetch_depth: 0, apt: [], brew: [], cask: [], script: '' });
  assert.deepEqual(c.gates[0], {
    name: 'unit', run: 'npm test', lane: 'pool', image: null, cpus: 8, timeout: 15, paths: ['src/**'], bases: ['main', 'release'],
    on: ['pr', 'ci-ref'], artifacts: ['test-results/**'], setup: false, env: { FOO: 'bar' }, build_cache: null, cache: null,
  });
});

test('a hosted gate may opt into the build cache', () => {
  const c = parseConfig('version: 1\ngates:\n  - {name: img, run: x, build_cache: gha}\n', pub);
  assert.equal(c.gates[0].build_cache, 'gha');
});

test('a gate on any lane may keep a directory cache, keyed by a command', () => {
  for (const lane of ['hosted', 'hosted-macos', 'pool', 'mac']) {
    const c = parseConfig(`version: 1\ngates:\n  - {name: gpu, run: x, lane: ${lane}, cache: {key: "grep -m1 'model name' /proc/cpuinfo"}}\n`, priv);
    assert.deepEqual(c.gates[0].cache, { key: "grep -m1 'model name' /proc/cpuinfo", seeds: 1 }, lane);
  }
  // Beside a build cache, and with setup: false.
  const both = parseConfig('version: 1\ngates:\n  - {name: img, run: x, setup: false, build_cache: gha, cache: {key: uname -m}}\n', pub);
  assert.deepEqual([both.gates[0].build_cache, both.gates[0].cache], ['gha', { key: 'uname -m', seeds: 1 }]);
});

test('a cache gate may ask a seed run for up to 8 jobs', () => {
  const seeds = (n) => parseConfig(`version: 1\ngates:\n  - {name: gpu, run: x, cache: {key: uname -m, seeds: ${n}}}\n`, pub).gates[0].cache;
  assert.deepEqual(seeds(1), { key: 'uname -m', seeds: 1 });
  assert.deepEqual(seeds(4), { key: 'uname -m', seeds: 4 });
  assert.deepEqual(seeds(8), { key: 'uname -m', seeds: 8 });
});

test('a pool gate defaults to 4 cpus', () => {
  const c = parseConfig('version: 1\ngates:\n  - {name: a, run: x, lane: pool}\n', priv);
  assert.equal(c.gates[0].cpus, 4);
});

test('A3: a pool gate in a public repo is refused with the exact message', () => {
  assert.deepEqual(
    errorsOf('version: 1\ngates:\n  - {name: big, run: x, lane: pool}\n', pub),
    ['lane "pool" is for private repos only (gate "big")'],
  );
});

test('a mac gate in a public repo is refused', () => {
  assert.deepEqual(
    errorsOf('version: 1\ngates:\n  - {name: e2e, run: x, lane: mac}\n', pub),
    ['lane "mac" is for private repos only (gate "e2e")'],
  );
});

test('hosted-macos is allowed in a public repo', () => {
  const c = parseConfig('version: 1\ngates:\n  - {name: m, run: x, lane: hosted-macos}\n', pub);
  assert.equal(c.gates[0].lane, 'hosted-macos');
});

test('image: a hosted-macos gate names a standard GitHub macOS image', () => {
  for (const image of ['xcode-27', 'macos-26', 'macos-15-intel', 'macos-latest']) {
    const c = parseConfig(`version: 1\ngates:\n  - {name: m, run: x, lane: hosted-macos, image: ${image}}\n`, pub);
    assert.equal(c.gates[0].image, image);
  }
});

const rejected = [
  ['an unparseable file', 'version: 1\ngates: [\n', /^\.github\/ci-kit\.yml is not valid YAML/],
  ['a non-mapping file', '- a\n', /^the config must be a mapping/],
  ['a missing version', 'gates:\n  - {name: a, run: x}\n', /^version: must be 1/],
  ['version 2', 'version: 2\ngates:\n  - {name: a, run: x}\n', /^version: must be 1/],
  ['an unknown top-level key', 'version: 1\nfoo: 1\ngates:\n  - {name: a, run: x}\n', /^unknown key "foo"/],
  ['missing gates', 'version: 1\n', /^gates: required/],
  ['empty gates', 'version: 1\ngates: []\n', /^gates: required/],
  ['an unknown setup key', 'version: 1\nsetup: {npm: true}\ngates:\n  - {name: a, run: x}\n', /^setup: unknown key "npm"/],
  ['an unquoted node version', 'version: 1\nsetup: {node: 24}\ngates:\n  - {name: a, run: x}\n', /^setup\.node: must be a string/],
  ['a non-boolean pnpm', 'version: 1\nsetup: {pnpm: "yes"}\ngates:\n  - {name: a, run: x}\n', /^setup\.pnpm: must be true or false/],
  ['a negative fetch_depth', 'version: 1\nsetup: {fetch_depth: -1}\ngates:\n  - {name: a, run: x}\n', /^setup\.fetch_depth: must be a whole number of commits, 0 for full history/],
  ['a fractional fetch_depth', 'version: 1\nsetup: {fetch_depth: 1.5}\ngates:\n  - {name: a, run: x}\n', /^setup\.fetch_depth: must be a whole number/],
  ['a quoted fetch_depth', 'version: 1\nsetup: {fetch_depth: "0"}\ngates:\n  - {name: a, run: x}\n', /^setup\.fetch_depth: must be a whole number/],
  ['a gate that is not a mapping', 'version: 1\ngates:\n  - unit\n', /^gates\[0\]: must be a mapping/],
  ['a gate without a name', 'version: 1\ngates:\n  - {run: x}\n', /^gates\[0\]: name: required/],
  ['a bad gate name', 'version: 1\ngates:\n  - {name: Unit, run: x}\n', /^gate "Unit": name: must match/],
  ['a reserved gate name', 'version: 1\ngates:\n  - {name: verdict, run: x}\n', /^gate "verdict": name: "verdict" is reserved/],
  ['a duplicate gate name', 'version: 1\ngates:\n  - {name: a, run: x}\n  - {name: a, run: y}\n', /^gate "a": name: duplicate/],
  ['a gate without run', 'version: 1\ngates:\n  - {name: a}\n', /^gate "a": run: required/],
  ['an unknown gate key', 'version: 1\ngates:\n  - {name: a, run: x, cmd: y}\n', /^gate "a": unknown key "cmd"/],
  ['image on another lane', 'version: 1\ngates:\n  - {name: a, run: x, image: xcode-27}\n', /^gate "a": image: only for lane hosted-macos/],
  ['a larger runner as image', 'version: 1\ngates:\n  - {name: a, run: x, lane: hosted-macos, image: macos-26-xlarge}\n', /^gate "a": image: must be macos-latest/],
  ['-intel on macos-latest', 'version: 1\ngates:\n  - {name: a, run: x, lane: hosted-macos, image: macos-latest-intel}\n', /^gate "a": image: must be macos-latest/],
  ['a self-hosted label as image', 'version: 1\ngates:\n  - {name: a, run: x, lane: hosted-macos, image: self-hosted}\n', /^gate "a": image: must be macos-latest/],
  ['a list as image', 'version: 1\ngates:\n  - {name: a, run: x, lane: hosted-macos, image: [xcode-27, self-hosted]}\n', /^gate "a": image: must be macos-latest/],
  ['an unknown lane', 'version: 1\ngates:\n  - {name: a, run: x, lane: cloud}\n', /^gate "a": lane: must be one of hosted, hosted-macos, pool, mac/],
  ['cpus off the pool', 'version: 1\ngates:\n  - {name: a, run: x, cpus: 4}\n', /^gate "a": cpus: only for lane pool/],
  ['cpus not a size', 'version: 1\ngates:\n  - {name: a, run: x, lane: pool, cpus: 3}\n', /^gate "a": cpus: must be one of 2, 4, 8, 16/],
  ['a zero timeout', 'version: 1\ngates:\n  - {name: a, run: x, timeout: 0}\n', /^gate "a": timeout: must be a whole number of minutes from 1 to 360/],
  ['a timeout over 360', 'version: 1\ngates:\n  - {name: a, run: x, timeout: 361}\n', /^gate "a": timeout: must be/],
  ['paths not a list', 'version: 1\ngates:\n  - {name: a, run: x, paths: "src/**"}\n', /^gate "a": paths: must be a list of strings/],
  ['a bracket expression in paths', 'version: 1\ngates:\n  - {name: a, run: x, paths: ["src/**", "src/[[:digit:]].js"]}\n', /^gate "a": paths\[1\]: "src\/\[\[:digit:\]\]\.js" uses bracket expressions/],
  ['a malformed range in paths', 'version: 1\ngates:\n  - {name: a, run: x, paths: ["src/[z-a].js"]}\n', /^gate "a": paths\[0\]: .*bracket expressions/],
  ['bases not a list', 'version: 1\ngates:\n  - {name: a, run: x, bases: main}\n', /^gate "a": bases: must be a non-empty list of branch names$/],
  ['an empty bases list', 'version: 1\ngates:\n  - {name: a, run: x, bases: []}\n', /^gate "a": bases: must be a non-empty list of branch names$/],
  ['an empty branch name in bases', 'version: 1\ngates:\n  - {name: a, run: x, bases: [main, ""]}\n', /^gate "a": bases: must be a non-empty list of branch names$/],
  ['a non-string branch in bases', 'version: 1\ngates:\n  - {name: a, run: x, bases: [1]}\n', /^gate "a": bases: must be a non-empty list of branch names$/],
  ...['release/*', 'v?', '[ab]', 'my branch', 'a~1', 'a^', 'a:b', 'a..b', '/main', 'main/', '-main', 'a//b', '.hidden', 'a.lock', 'a\\b']
    .map((b) => [`a bases entry that is not a branch name (${b})`, `version: 1\ngates:\n  - {name: a, run: x, bases: [main, ${JSON.stringify(b)}]}\n`, /^gate "a": bases: not a branch name \(exact names, no globs\): /]),
  ['an unknown event', 'version: 1\ngates:\n  - {name: a, run: x, on: [push]}\n', /^gate "a": on: "push" is not one of pr, ci-ref, dispatch/],
  ['an empty on list', 'version: 1\ngates:\n  - {name: a, run: x, on: []}\n', /^gate "a": on: must list at least one/],
  ['artifacts not a list', 'version: 1\ngates:\n  - {name: a, run: x, artifacts: 1}\n', /^gate "a": artifacts: must be a list of strings/],
  ['a non-boolean gate setup', 'version: 1\ngates:\n  - {name: a, run: x, setup: no-thanks}\n', /^gate "a": setup: must be true or false/],
  ['a non-string env value', 'version: 1\ngates:\n  - {name: a, run: x, env: {N: 1}}\n', /^gate "a": env\.N: must be a string/],
  ['a bad env name', 'version: 1\ngates:\n  - {name: a, run: x, env: {"1X": "y"}}\n', /^gate "a": env: "1X" is not a valid variable name/],
  ['an unknown build cache', 'version: 1\ngates:\n  - {name: a, run: x, build_cache: s3}\n', /^gate "a": build_cache: must be one of gha$/],
  ['a boolean build cache', 'version: 1\ngates:\n  - {name: a, run: x, build_cache: true}\n', /^gate "a": build_cache: must be one of gha$/],
  ['a build cache off the hosted lane', 'version: 1\ngates:\n  - {name: a, run: x, lane: pool, build_cache: gha}\n', /^gate "a": build_cache: only for lane hosted$/],
  ['a build cache in the shared setup', 'version: 1\nsetup: {build_cache: gha}\ngates:\n  - {name: a, run: x}\n', /^setup: unknown key "build_cache"/],
  ['a cache that is a string', 'version: 1\ngates:\n  - {name: a, run: x, cache: "uname -m"}\n', /^gate "a": cache: must be a mapping with a key command/],
  ['a cache that is true', 'version: 1\ngates:\n  - {name: a, run: x, cache: true}\n', /^gate "a": cache: must be a mapping/],
  ['an empty cache', 'version: 1\ngates:\n  - {name: a, run: x, cache:}\n', /^gate "a": cache: must be a mapping/],
  ['a cache that is a list', 'version: 1\ngates:\n  - {name: a, run: x, cache: [uname]}\n', /^gate "a": cache: must be a mapping/],
  ['a cache without a key', 'version: 1\ngates:\n  - {name: a, run: x, cache: {}}\n', /^gate "a": cache\.key: required/],
  ['an empty cache key', 'version: 1\ngates:\n  - {name: a, run: x, cache: {key: ""}}\n', /^gate "a": cache\.key: must be a non-empty string$/],
  ['a blank cache key', 'version: 1\ngates:\n  - {name: a, run: x, cache: {key: "  "}}\n', /^gate "a": cache\.key: must be a non-empty string$/],
  ['a numeric cache key', 'version: 1\ngates:\n  - {name: a, run: x, cache: {key: 1}}\n', /^gate "a": cache\.key: must be a non-empty string$/],
  ['a list as cache key', 'version: 1\ngates:\n  - {name: a, run: x, cache: {key: [uname, -m]}}\n', /^gate "a": cache\.key: must be a non-empty string$/],
  ['an unknown cache key', 'version: 1\ngates:\n  - {name: a, run: x, cache: {key: uname, path: /tmp/x}}\n', /^gate "a": cache: unknown key "path" \(allowed: key, seeds\)$/],
  ...['0', '9', '-1', '2.5', '"2"', 'true', 'null', '[2]'].map((n) => [`cache seeds of ${n}`, `version: 1\ngates:\n  - {name: a, run: x, cache: {key: uname, seeds: ${n}}}\n`, /^gate "a": cache\.seeds: must be a whole number of jobs from 1 to 8$/]),
  ['seeds without a key', 'version: 1\ngates:\n  - {name: a, run: x, cache: {seeds: 2}}\n', /^gate "a": cache\.key: required/],
  ['a cache in the shared setup', 'version: 1\nsetup: {cache: {key: uname}}\ngates:\n  - {name: a, run: x}\n', /^setup: unknown key "cache"/],
  ['an env name the kit sets', 'version: 1\ngates:\n  - {name: a, run: x, env: {CI_KIT_BASE: "y"}}\n', /^gate "a": env: "CI_KIT_BASE" is reserved: the kit sets CI_KIT_\* variables/],
];

for (const [what, text, pattern] of rejected) {
  test(`rejects ${what}`, () => {
    const messages = errorsOf(text);
    assert.ok(messages.some((m) => pattern.test(m)), `got: ${JSON.stringify(messages)}`);
  });
}

test('every error is reported, not only the first', () => {
  const messages = errorsOf('version: 1\ngates:\n  - {name: a, run: x, lane: pool}\n  - {name: b, timeout: 0}\n', pub);
  assert.deepEqual(messages, [
    'lane "pool" is for private repos only (gate "a")',
    'gate "b": run: required',
    'gate "b": timeout: must be a whole number of minutes from 1 to 360',
  ]);
});

test('an environment declaration needs no gates, or may explicitly have none', () => {
  const text = `version: 1
setup:
  apt: [zsh, fonts-noto-cjk, libstdc++6]
  brew: [poppler, postgresql@16, owner/tap/name]
  cask: [libreoffice, owner/tap/app]
  script: .github/ci-setup.sh
`;
  for (const suffix of ['', 'gates: []\n']) {
    const config = parseConfig(text + suffix, pub);
    assert.deepEqual(config.gates, []);
    assert.deepEqual(config.setup, {
      node: '', pnpm: false, install: '', fetch_depth: 1,
      apt: ['zsh', 'fonts-noto-cjk', 'libstdc++6'],
      brew: ['poppler', 'postgresql@16', 'owner/tap/name'],
      cask: ['libreoffice', 'owner/tap/app'], script: '.github/ci-setup.sh',
    });
  }
  for (const declaration of ['apt: [zsh]', 'brew: [hello]', 'cask: [app]', 'script: setup.sh']) {
    assert.deepEqual(parseConfig(`version: 1\nsetup: {${declaration}}`, pub).gates, []);
  }
});

test('empty or legacy-only setup still needs gates; a declaration cannot hide malformed gates', () => {
  for (const setup of ['{}', '{apt: [], brew: [], cask: []}', '{node: "22", install: npm ci}']) {
    assert.ok(errorsOf(`version: 1\nsetup: ${setup}`).includes('gates: required, a non-empty list'));
  }
  for (const gates of ['null', '{}', 'unit']) {
    assert.ok(errorsOf(`version: 1\nsetup: {apt: [zsh]}\ngates: ${gates}`).includes('gates: required, a non-empty list'));
  }
});

for (const [key, values] of Object.entries({
  apt: ['zsh', '["zsh=5.9"]', '["-zsh"]', '["pkg;id"]', '[2]', 'null', '[""]', '["owner/pkg"]'],
  brew: ['hello', '["hello=1"]', '["--debug"]', '["a/b/c/d"]', '[true]', 'null'],
  cask: ['app', '["app=1"]', '["app;id"]', '[{}]', 'null'],
  script: ['"/tmp/setup.sh"', '"../setup.sh"', '"dir/../setup.sh"', '"dir\\\\setup.sh"', 'true', '""', 'null'],
})) {
  for (const value of values) test(`rejects malformed setup.${key}: ${value}`, () => {
    const messages = errorsOf(`version: 1\nsetup: {${key}: ${value}}\ngates: [{name: unit, run: true}]`);
    assert.ok(messages.some((m) => m.startsWith(`setup.${key}:`)), messages.join('\n'));
  });
}

test('bases accepts ordinary branch names', () => {
  const c = parseConfig('version: 1\ngates:\n  - {name: a, run: x, bases: [main, release/2.x, feature/a-b_c, v1.2]}\n', pub);
  assert.deepEqual(c.gates[0].bases, ['main', 'release/2.x', 'feature/a-b_c', 'v1.2']);
});
