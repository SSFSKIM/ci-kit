import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { parseConfig } from '../plan/config.mjs';
import { planOutput } from '../plan/select.mjs';
import { parse } from '../vendor/yaml/dist/index.js';
import { setupHash } from '../setup/hash.mjs';

const APPLY = new URL('../setup/apply.mjs', import.meta.url);
const ACTION = fileURLToPath(new URL('../setup/index.mjs', import.meta.url));
const setup = (fields = {}) => ({ apt: [], brew: [], cask: [], node: '', pnpm: false, install: '', script: '', fetch_depth: 1, ...fields });

test('the shared hash is canonical, content-sensitive, and excludes only fetch_depth', () => {
  const declaration = setup({ apt: ['zsh', 'cowsay', 'zsh'], brew: ['hello'], cask: ['app'], script: 'setup.sh', node: '22', pnpm: true, install: 'npm ci' });
  const bytes = Buffer.from('echo ready\n');
  const canonical = { apt: ['cowsay', 'zsh'], brew: ['hello'], cask: ['app'], node: '22', pnpm: true, install: 'npm ci', script: 'setup.sh', script_sha256: createHash('sha256').update(bytes).digest('hex') };
  const hash = setupHash(declaration, bytes);
  assert.equal(hash, createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 16));
  assert.equal(hash, setupHash({ ...Object.fromEntries(Object.entries(declaration).reverse()), apt: ['cowsay', 'zsh'], fetch_depth: 0 }, bytes));
  for (const [key, value] of Object.entries({ apt: ['zsh'], brew: ['other'], cask: ['other'], node: '24', pnpm: false, install: 'npm install', script: 'other.sh' })) {
    assert.notEqual(hash, setupHash({ ...declaration, [key]: value }, bytes), key);
  }
  assert.notEqual(hash, setupHash(declaration, Buffer.from('echo changed\n')));
  assert.equal(setupHash(setup({ node: '22', install: 'npm ci' })), 'none');
  assert.throws(() => setupHash(declaration), /script/i, 'a script cannot silently hash as empty when its bytes were not read');
});

// The executable seam replaces package-manager commands, never the applier. Every call records its argv and the
// noninteractive environment. Scripts and install commands are real bash processes in a temporary checkout.
function fixture(t, fields, state = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-kit-setup-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.github'));
  writeFileSync(join(root, '.github/ci-kit.yml'), JSON.stringify({ version: 1, setup: fields, gates: [{ name: 'unit', run: 'true' }] }));
  writeFileSync(join(root, 'state.json'), JSON.stringify(state));
  const shim = `#!${process.execPath}
const fs = require('node:fs');
const cp = require('node:child_process');
const path = require('node:path');
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const root = process.env.FIXTURE;
const state = JSON.parse(fs.readFileSync(path.join(root, 'state.json')));
const curlrc = process.env.HOMEBREW_CURLRC && fs.existsSync(process.env.HOMEBREW_CURLRC) ? fs.readFileSync(process.env.HOMEBREW_CURLRC, 'utf8') : null;
fs.appendFileSync(path.join(root, 'calls'), JSON.stringify({name, args, frontend: process.env.DEBIAN_FRONTEND, noninteractive: process.env.NONINTERACTIVE, curlrc}) + '\\n');
if (name === 'sudo') {
  if (args.shift() !== '-n') process.exit(99);
  if (args[0] === '--') args.shift();
  const r = cp.spawnSync(args.shift(), args, {stdio: 'inherit', env: process.env});
  process.exit(r.status ?? 99);
}
let out = '', err = '', code = 0;
if (name === 'dpkg-query') { out = state.dpkg ?? ''; code = state.queryCode ?? 0; }
// apt-get answers --print-uris from the lists the state gives: a file to download per name by default, state.uris when
// set, and a failed request for state.unknown, a name the lists do not know. An update exits state.updateCode.
if (name === 'apt-get') {
  if (args.includes('--print-uris')) {
    if (state.unknown) { err = 'E: Unable to locate package ' + state.unknown; code = 100; }
    else out = (state.uris ?? args.slice(1).filter((a) => !a.startsWith('-')).map((n) => "'http://mirror/" + n + ".deb' " + n + '.deb 1 SHA256:00')).map((l) => l + '\\n').join('');
  } else if (args[0] === 'update') { code = state.updateCode ?? 0; err = code ? 'E: update failed' : ''; }
  else if (args[0] === 'install') { err = state.aptError ?? ''; code = err ? 1 : 0; }
}
if (name === 'brew') {
  // A presence query lists state.casks; a query of one cask answers its state.info entry (url, sha256), if any.
  if (args[0] === 'info') out = JSON.stringify(args.includes('--installed') ? {formulae: state.formulae ?? [], casks: state.casks ?? []} : {formulae: [], casks: [state.info?.[args.at(-1)]].filter(Boolean)});
  else if (args[0] === 'list') out = state.artifacts ?? '';
  else if (args[0] === '--cache') out = args.length === 1 ? state.cacheRoot ?? root : (state.cache ?? {})[args.at(-1)] ?? '';
  else if (args[0] === 'install') {
    // state.brewErrorTimes: only the first n installs fail (this call is already in the calls file).
    const installs = fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\\n').map(JSON.parse).filter((c) => c.name === 'brew' && c.args[0] === 'install').length;
    // state.brewErrors: the nth install's error ('' for success), in place of the two above.
    err = state.brewErrors ? state.brewErrors[installs - 1] ?? '' : installs > (state.brewErrorTimes ?? Infinity) ? '' : state.brewError ?? ''; code = err ? 1 : 0;
  }
  if (['list', 'info'].includes(args[0]) && state.queryCode) code = state.queryCode;
}
if (name === 'xattr') { code = (state.quarantined ?? []).includes(args.at(-1)) ? 0 : 1; out = code ? '' : '0081;test'; }
process.stdout.write(out); process.stderr.write(err); process.exit(code);
`;
  const env = { ...process.env, FIXTURE: root, CI_KIT_SETUP_HASH: '', GITHUB_OUTPUT: '', CI: '', CI_KIT_SETUP_MODE: '', INPUT_ROOT: root, INPUT_INSTALL: 'false', INPUT_SKIP: '', CI_KIT_SETUP_INSTALL_RETRY_S: '0' };
  for (const [name, key] of Object.entries({ 'dpkg-query': 'DPKG_QUERY', 'apt-get': 'APT_GET', sudo: 'SUDO', brew: 'BREW', xattr: 'XATTR' })) {
    const path = join(root, name);
    writeFileSync(path, shim, { mode: 0o755 });
    env[`CI_KIT_SETUP_${key}`] = path;
  }
  return {
    root, env,
    calls: () => existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').map(JSON.parse) : [],
    run(options = {}, extraEnv = {}) {
      const program = `import { applySetup } from ${JSON.stringify(APPLY.href)};
try { const result = await applySetup(${JSON.stringify({ root, platform: 'linux', ...options })}); console.log('RESULT=' + JSON.stringify(result)); }
catch (e) { console.error(e.message); process.exitCode = 1; }`;
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', program], { cwd: root, env: { ...env, ...extraEnv }, encoding: 'utf8' });
      return { ...r, result: r.status === 0 ? JSON.parse(r.stdout.match(/^RESULT=(.*)$/m)[1]) : null };
    },
    script(text) { writeFileSync(join(root, 'setup.sh'), text); },
  };
}
const successful = (r) => assert.equal(r.status, 0, r.stderr + r.stdout);

test('Linux checks once, ignores residual config, and installs only missing names, without interactive sudo', (t) => {
  const f = fixture(t, { apt: ['zsh', 'cowsay', 'cowsay'], brew: ['hello'], cask: ['app'] }, { dpkg: 'zsh\tinstalled\ncowsay\tconfig-files\n' });
  const r = f.run();
  successful(r);
  assert.equal(r.result.installed, 'apt:cowsay');
  assert.equal(r.result.stale, false);
  const calls = f.calls();
  assert.equal(calls.filter((c) => c.name === 'dpkg-query').length, 1);
  assert.equal(calls.filter((c) => c.name === 'brew').length, 0);
  assert.deepEqual(calls.filter((c) => c.name === 'apt-get').map((c) => c.args), [['install', '--print-uris', '-qq', '-y', '--no-install-recommends', 'cowsay'], ['update', '-o', 'Acquire::Retries=3', '-o', 'Acquire::http::Timeout=30', '-o', 'Acquire::https::Timeout=30'], ['install', '-o', 'Acquire::Retries=3', '-o', 'Acquire::http::Timeout=30', '-o', 'Acquire::https::Timeout=30', '-y', '--no-install-recommends', 'cowsay']]);
  assert.equal(calls.find((c) => c.name === 'apt-get' && c.args[0] === 'install' && !c.args.includes('--print-uris')).frontend, 'noninteractive');
  assert.match(r.stdout, /ci-kit setup: declared apt 2, brew 0, cask 0, script no; installed apt:cowsay in [\d.]+ s/);
});

test('a job skips only the named kind, preserves the declaration hash, and still runs script and install', (t) => {
  const fields = { apt: ['libreoffice'], brew: ['libreoffice', 'owner/tap/tool'], cask: ['libreoffice'], script: 'setup.sh', install: 'cat ready > installed' };
  const f = fixture(t, fields);
  f.script('printf "%s" "$CI_KIT_SETUP_MODE" > ready');
  const hash = setupHash(setup(fields), readFileSync(join(f.root, 'setup.sh')));
  const declaration = readFileSync(join(f.root, '.github/ci-kit.yml'), 'utf8');
  const r = f.run({ platform: 'darwin', skip: '  cask:libreoffice\n brew:owner/tap/tool\t cask:libreoffice ', install: true }, { CI_KIT_SETUP_HASH: hash });
  successful(r);
  assert.equal(r.result.hash, hash);
  assert.equal(r.result.stale, false);
  assert.equal(r.result.installed, 'brew:libreoffice');
  assert.deepEqual(f.calls().map((c) => c.args), [
    ['info', '--json=v2', '--installed', '--formula'], ['install', 'libreoffice'],
  ]);
  assert.match(r.stdout, /skipped cask:libreoffice brew:owner\/tap\/tool/);
  assert.equal(readFileSync(join(f.root, 'installed'), 'utf8'), 'job');
  assert.equal(readFileSync(join(f.root, '.github/ci-kit.yml'), 'utf8'), declaration);
});

test('Linux skips declared apt names and accepts skips declared for the other platform', (t) => {
  const f = fixture(t, { apt: ['zsh', 'cowsay'], cask: ['libreoffice'] });
  const r = f.run({ skip: 'apt:zsh cask:libreoffice' });
  successful(r);
  assert.equal(r.result.installed, 'apt:cowsay');
  assert.deepEqual(f.calls().filter((c) => c.name === 'apt-get').map((c) => c.args), [
    ['install', '--print-uris', '-qq', '-y', '--no-install-recommends', 'cowsay'], ['update', '-o', 'Acquire::Retries=3', '-o', 'Acquire::http::Timeout=30', '-o', 'Acquire::https::Timeout=30'], ['install', '-o', 'Acquire::Retries=3', '-o', 'Acquire::http::Timeout=30', '-o', 'Acquire::https::Timeout=30', '-y', '--no-install-recommends', 'cowsay'],
  ]);
});

test('skipping the whole active package list avoids even its presence query', (t) => {
  const f = fixture(t, { apt: ['zsh'], brew: ['hello'], cask: ['libreoffice'] }, { queryCode: 2 });
  for (const platform of ['linux', 'darwin']) {
    const r = f.run({ platform, skip: 'apt:zsh brew:hello cask:libreoffice' });
    successful(r);
    assert.equal(r.result.installed, '');
  }
  assert.deepEqual(f.calls(), []);
});

test('invalid and undeclared skips fail before any package or script side effects', (t) => {
  const f = fixture(t, { apt: ['zsh'], cask: ['libreoffice'], script: 'setup.sh' });
  f.script('touch ran');
  for (const skip of ['libreoffice', 'casks:libreoffice', 'cask:', 'cask:libreoffice,cask:other', 'cask:libreoffic', 'brew:libreoffice', 'apt:zsh cask:typo']) {
    const r = f.run({ skip });
    assert.equal(r.status, 1, skip);
    assert.match(r.stderr, /skip.*declared.*(apt|brew|cask):/i);
  }
  assert.deepEqual(f.calls(), []);
  assert.equal(existsSync(join(f.root, 'ran')), false);
});

test('a bake cannot omit packages while recording the full declaration hash', (t) => {
  const f = fixture(t, { apt: ['zsh'] });
  const r = f.run({ mode: 'bake', skip: 'apt:zsh' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /skip.*job/i);
  assert.deepEqual(f.calls(), []);
});

test('the JavaScript action forwards skip and writes the unchanged hash with no installed packages', (t) => {
  const fields = { apt: ['zsh'], brew: ['hello'], cask: ['libreoffice'] };
  const f = fixture(t, fields, { queryCode: 2 });
  const output = join(f.root, 'outputs');
  const r = spawnSync(process.execPath, [ACTION], {
    env: { ...f.env, INPUT_SKIP: 'apt:zsh brew:hello cask:libreoffice', GITHUB_OUTPUT: output }, encoding: 'utf8',
  });
  successful(r);
  assert.equal(readFileSync(output, 'utf8'), `hash=${setupHash(setup(fields))}\ninstalled=\nstale=false\n`);
  assert.match(r.stdout, /skipped .*cask:libreoffice/);
  assert.deepEqual(f.calls(), []);
});

test('a matching image still checks packages and runs the script, but needs no install', (t) => {
  const fields = { apt: ['zsh'], script: 'setup.sh' };
  const f = fixture(t, fields, { dpkg: 'zsh\tinstalled\n' });
  f.script('printf "%s %s %s" "$CI" "$CI_KIT_SETUP_MODE" "$PWD" > script-result');
  const hash = setupHash(setup(fields), readFileSync(join(f.root, 'setup.sh')));
  const r = f.run({}, { CI_KIT_SETUP_HASH: hash });
  successful(r);
  assert.equal(r.result.hash, hash);
  assert.equal(r.result.stale, false);
  assert.equal(r.result.installed, '');
  assert.match(r.stdout, new RegExp(`ci-kit setup: image matches setup ${hash}`));
  assert.match(r.stdout, /installed nothing/);
  assert.equal(readFileSync(join(f.root, 'script-result'), 'utf8'), `true job ${f.root}`);
  assert.deepEqual(f.calls().map((c) => c.name), ['dpkg-query']);
});

test('a stale image names both hashes and still installs the difference', (t) => {
  const f = fixture(t, { apt: ['cowsay'] });
  const r = f.run({}, { CI_KIT_SETUP_HASH: '0123456789abcdef' });
  successful(r);
  assert.equal(r.result.stale, true);
  assert.match(r.stdout, new RegExp(`::notice::.*0123456789abcdef.*${r.result.hash}`));
  assert.equal(r.result.installed, 'apt:cowsay');
});

test('macOS checks each list once, understands full names, and reports quarantined newly installed apps', (t) => {
  const f = fixture(t, { apt: ['zsh'], brew: ['hello', 'owner/tap/tool', 'homebrew/core/poppler'], cask: ['old-app', 'new-app'] }, {
    formulae: [
      { name: 'tool', full_name: 'owner/tap/tool', tap: 'owner/tap', aliases: [], oldnames: [], installed: [{ version: '1.0' }] },
      { name: 'poppler', full_name: 'poppler', tap: 'homebrew/core', aliases: [], oldnames: [], installed: [{ version: '1.0' }] },
    ],
    casks: [{ token: 'old-app', full_token: 'old-app', tap: 'homebrew/cask', old_tokens: [], installed: '1.0' }],
  });
  const app = join(f.root, 'Applications/New App.app');
  const approved = join(f.root, 'Applications/Approved.app');
  const link = join(f.root, 'Caskroom/new-app/1/New App.app');
  mkdirSync(app, { recursive: true });
  mkdirSync(approved, { recursive: true });
  mkdirSync(join(f.root, 'Caskroom/new-app/1'), { recursive: true });
  symlinkSync(app, link);
  const state = JSON.parse(readFileSync(join(f.root, 'state.json'), 'utf8'));
  writeFileSync(join(f.root, 'state.json'), JSON.stringify({ ...state,
    artifacts: `==> App\n${link} (12 files, 2MB)\n${approved} (3 files)\n==> Binary\n/usr/local/bin/new-app\n`, quarantined: [app],
  }));
  const r = f.run({ platform: 'darwin' });
  successful(r);
  assert.equal(r.result.installed, 'brew:hello cask:new-app');
  assert.deepEqual(r.result.quarantined, [app]);
  assert.deepEqual(f.calls().filter((c) => c.name === 'xattr').map((c) => c.args.at(-1)), [app, approved]);
  assert.doesNotMatch(r.stdout, /Caskroom/);
  const calls = f.calls();
  assert.equal(calls.filter((c) => c.name === 'brew' && c.args[0] === 'info').length, 2);
  assert.deepEqual(calls.filter((c) => c.name === 'brew' && c.args[0] === 'install').map((c) => c.args), [['install', 'hello'], ['install', '--cask', 'new-app']]);
  assert.ok(calls.filter((c) => c.name === 'brew' && c.args[0] === 'install').every((c) => c.noninteractive === '1'));
  assert.equal(calls.filter((c) => ['dpkg-query', 'apt-get', 'sudo'].includes(c.name)).length, 0);
  assert.match(r.stdout, /::warning::.*\/Applications\/New App\.app.*first.run/);
  assert.match(r.stdout, /declared apt 0, brew 3, cask 2, script no/);
});

for (const message of ['sudo: a terminal is required to read the password', 'Password:', 'sudo: a password is required']) {
  test(`a cask requiring privilege fails promptly with manual-install guidance: ${message}`, (t) => {
    const f = fixture(t, { cask: ['privileged-app'] }, { brewError: message });
    const r = f.run({ platform: 'darwin' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /cask.*privileged-app.*administrator.*manual/i);
  });
}

const CHECKSUM = 'Error: Cask app (1.0) reports different checksum: 00aa\napp: Download failed for app.';
const installs = (f) => f.calls().filter((c) => c.name === 'brew' && c.args[0] === 'install').length;
const state = (f, value) => writeFileSync(join(f.root, 'state.json'), JSON.stringify(value));
test('a cask download that fails its checksum is removed from the cache and asked again, and a later success passes', (t) => {
  const f = fixture(t, { cask: ['app', 'other'] });
  const download = join(f.root, 'downloads--app.dmg'), link = join(f.root, 'app--1.0.dmg'), kept = join(f.root, 'other--2.0.dmg');
  for (const file of [download, kept]) writeFileSync(file, 'archive');
  symlinkSync(download, link);
  state(f, { brewError: CHECKSUM, brewErrorTimes: 2, cache: { app: link, other: kept } });
  const r = f.run({ platform: 'darwin' });
  successful(r);
  assert.equal(r.result.installed, 'cask:app cask:other');
  assert.equal(installs(f), 3);
  assert.equal(existsSync(download) || existsSync(link), false);
  assert.equal(existsSync(kept), true, 'only the refused cask loses its download');
  assert.match(r.stdout, /::warning::ci-kit setup: the download of cask app failed its checksum \(try 2 of 3\)/);
});

test('the install\'s own checksum error counts as a refusal: the download is removed, asked again, and no host is kept away', (t) => {
  const f = fixture(t, { cask: ['app'] });
  const download = join(f.root, 'app--1.0.dmg');
  writeFileSync(download, 'archive');
  state(f, { brewError: '::error::app: SHA-256 mismatch%0AExpected: de94%0A  Actual: 6652%0A    File: ' + download, brewErrorTimes: 1, cache: { app: download } });
  const r = f.run({ platform: 'darwin' });
  successful(r);
  assert.equal(installs(f), 2);
  assert.equal(existsSync(download), false);
  assert.equal(f.calls().some((c) => c.curlrc), false);
  assert.match(r.stdout, /::warning::ci-kit setup: the download of cask app failed its checksum \(try 1 of 3\); it is removed/);
});

test('an install that kept away from the cask\'s host and still failed is asked again with every host reachable, under the runner\'s own curl configuration', async (t) => {
  const server = await mirrors(t, { 'good/app.dmg': NAMED });
  writeFileSync(join(server.dir, 'app.dmg.meta4'), metalink({ size: NAMED.length, sha256: sha(NAMED), urls: [[1, `${server.url}/good/app.dmg`]] }));
  const f = refusedCask(t, { url: `${server.url}/app.dmg`, sha256: sha(NAMED) });
  state(f, { ...JSON.parse(readFileSync(join(f.root, 'state.json'), 'utf8')), brewErrors: [CHECKSUM, 'Error: Download failed: https://elsewhere/other.dmg'] });
  writeFileSync(join(f.root, 'runner.curlrc'), 'cacert = /etc/runner-ca.pem');
  const r = f.run({ platform: 'darwin' }, { HOMEBREW_CURLRC: join(f.root, 'runner.curlrc') });
  successful(r);
  const port = new URL(server.url).port;
  assert.deepEqual(f.calls().filter((c) => c.name === 'brew' && c.args[0] === 'install').map((c) => c.curlrc), ['cacert = /etc/runner-ca.pem', `cacert = /etc/runner-ca.pem\nconnect-to = "127.0.0.1:${port}:127.0.0.1:9"\n`, 'cacert = /etc/runner-ca.pem']);
  assert.match(r.stdout, /::warning::ci-kit setup: the install that kept away from the refused cask's host failed \(try 2 of 3\); it is asked again with every host reachable/);
});

test('a cask checksum failure on every try fails the step with Homebrew\'s message, and no other failure is asked again', (t) => {
  const f = fixture(t, { cask: ['app', '1password'] });
  state(f, { brewError: CHECKSUM, cache: { app: join(f.root, 'app--1.0.dmg') } }); // nothing cached: Homebrew removed it itself
  const r = f.run({ platform: 'darwin' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cask install app, 1password failed.*reports different checksum/s);
  assert.doesNotMatch(r.stderr, /administrator/);
  assert.equal(installs(f), 3);
  const other = fixture(t, { cask: ['app'] }, { brewError: 'Error: No available cask with the name app' });
  assert.equal(other.run({ platform: 'darwin' }).status, 1);
  assert.equal(installs(other), 1);
});

test('the refused cask is evicted under its declared tap name, an ambiguous token evicts nothing, and a prompt beside it ends the step', (t) => {
  const tapped = fixture(t, { cask: ['vendor/tap/app'] });
  state(tapped, { brewError: CHECKSUM, brewErrorTimes: 1, cache: { 'vendor/tap/app': join(tapped.root, 'app--1.0.dmg') } });
  successful(tapped.run({ platform: 'darwin' }));
  assert.deepEqual(tapped.calls().filter((c) => c.args[0] === '--cache' && c.args.length > 1).map((c) => c.args.at(-1)), ['vendor/tap/app']);
  const twins = fixture(t, { cask: ['a/tap/app', 'b/tap/app'] }, { brewError: CHECKSUM });
  assert.match(twins.run({ platform: 'darwin' }).stderr, /reports different checksum/);
  assert.equal(installs(twins), 1);
  assert.equal(twins.calls().some((c) => c.args[0] === '--cache'), false);
  const mixed = fixture(t, { cask: ['app', 'privileged-app'] }, { brewError: `${CHECKSUM}\nsudo: a password is required` });
  assert.match(mixed.run({ platform: 'darwin' }).stderr, /administrator.*manual/i);
  assert.equal(installs(mixed), 1);
});

test('a cached download that resolves outside Homebrew\'s cache is left alone, and the checksum failure is still the error', (t) => {
  const f = fixture(t, { cask: ['app'] });
  const cache = join(f.root, 'cache'), outside = join(f.root, 'precious.dmg');
  mkdirSync(cache);
  writeFileSync(outside, 'not ours');
  symlinkSync(outside, join(cache, 'app--1.0.dmg'));
  state(f, { brewError: CHECKSUM, cacheRoot: cache, cache: { app: join(cache, 'app--1.0.dmg') } });
  const r = f.run({ platform: 'darwin' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /reports different checksum.*could not be removed.*outside Homebrew's cache/s);
  assert.equal(existsSync(outside) && existsSync(join(cache, 'app--1.0.dmg')), true);
  assert.equal(installs(f), 1);
  assert.doesNotMatch(r.stdout, /::warning::/);
});

// Mirrors and a Metalink on a local server in its own process (the applier runs under spawnSync, which blocks this
// one). HEAD answers a file's length, except under /nolength*/ (no length stated, the body chunked); /stall/ never
// answers. Every request is logged as "METHOD /path".
async function mirrors(t, files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ci-kit-mirrors-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  const server = spawn(process.execPath, ['-e', `
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const dir = process.argv[1];
http.createServer((req, res) => {
  fs.appendFileSync(path.join(dir, '.requests'), req.method + ' ' + req.url + '\\n');
  if (req.url.startsWith('/stall/')) return;
  const file = path.join(dir, req.url);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return res.writeHead(404).end();
  res.writeHead(200, req.url.startsWith('/nolength') ? {} : { 'content-length': fs.statSync(file).size });
  if (req.method === 'HEAD') res.end(); else fs.createReadStream(file).pipe(res);
}).listen(0, '127.0.0.1', function () { console.log(this.address().port); });`, dir], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => server.kill());
  const [port] = await once(server.stdout, 'data');
  const requests = () => existsSync(join(dir, '.requests')) ? readFileSync(join(dir, '.requests'), 'utf8').trim().split('\n') : [];
  return { dir, url: `http://127.0.0.1:${String(port).trim()}`, requests };
}
const metalink = ({ size, sha256, urls }) => `<?xml version="1.0" encoding="UTF-8"?>
<metalink xmlns="urn:ietf:params:xml:ns:metalink">
  <file name="app.dmg">
    <size>${size}</size>
    <hash type="md5">404fefb1cdd8ecd7a5628d4903658697</hash>
    <hash type="sha-256">${sha256}</hash>
${urls.map(([priority, url]) => `    <url location="us" priority="${priority}">${url}</url>`).join('\n')}
  </file>
</metalink>
`;
const sha = (text) => createHash('sha256').update(text).digest('hex');
const NAMED = 'the dmg the cask names', FORGED = 'the dmg the cask nameS', RERELEASED = 'the dmg re-released, a little longer';
// One declared cask whose first install fails its checksum, with the refused download in Homebrew's cache.
function refusedCask(t, info) {
  const f = fixture(t, { cask: ['app'] });
  const downloads = join(f.root, 'cache/downloads'), entry = join(downloads, 'abc--app.dmg');
  mkdirSync(downloads, { recursive: true });
  writeFileSync(entry, RERELEASED);
  state(f, { brewError: CHECKSUM, brewErrorTimes: 1, cacheRoot: join(f.root, 'cache'), cache: { app: entry }, info: { app: { token: 'app', ...info } } });
  return { ...f, downloads, entry };
}

test('a refused cask whose URL publishes a Metalink gets the file the cask names from its mirrors, passing over another size, for the next install', async (t) => {
  const server = await mirrors(t, { 'other/app.dmg': RERELEASED, 'good/app.dmg': NAMED, 'later/app.dmg': NAMED });
  writeFileSync(join(server.dir, 'app.dmg.meta4'), metalink({ size: NAMED.length, sha256: sha(NAMED), urls: [[3, `${server.url}/later/app.dmg`], [1, `${server.url}/other/app.dmg`], [2, `${server.url}/good/app.dmg`]] }));
  const f = refusedCask(t, { url: `${server.url}/app.dmg`, sha256: sha(NAMED) });
  // Another run's staging file, or a link planted where one would be: never written through, never removed.
  const outside = join(f.root, 'precious');
  writeFileSync(outside, 'not ours');
  symlinkSync(outside, join(f.downloads, '.ci-kit-abc--app.dmg'));
  const r = f.run({ platform: 'darwin' });
  successful(r);
  assert.equal(r.result.installed, 'cask:app');
  assert.equal(readFileSync(f.entry, 'utf8'), NAMED);
  assert.equal(readFileSync(outside, 'utf8'), 'not ours');
  assert.deepEqual(readdirSync(f.downloads).sort(), ['.ci-kit-abc--app.dmg', 'abc--app.dmg'], 'no staging file of this run is left');
  assert.deepEqual(server.requests(), ['GET /app.dmg.meta4', 'HEAD /other/app.dmg', 'HEAD /good/app.dmg', 'GET /good/app.dmg']);
  assert.equal(installs(f), 2);
  assert.match(r.stdout, /::warning::ci-kit setup: the download of cask app failed its checksum \(try 1 of 3\); mirror 127\.0\.0\.1, listed in its Metalink, holds the file the cask names/);
  // The install after the placement cannot reach the cask's URL, so Homebrew keeps the placed file; the first could.
  const port = new URL(server.url).port;
  assert.deepEqual(f.calls().filter((c) => c.name === 'brew' && c.args[0] === 'install').map((c) => c.curlrc), [null, `connect-to = "127.0.0.1:${port}:127.0.0.1:9"\n`]);
  assert.equal(readdirSync(tmpdir()).some((n) => n.startsWith('ci-kit-curlrc-') && existsSync(join(tmpdir(), n, 'curlrc')) && readFileSync(join(tmpdir(), n, 'curlrc'), 'utf8').includes(`:${port}:`)), false, 'the curl config is removed');
});

test('a mirror file that fails the cask\'s sha256 is not placed, at most two are downloaded, and the refused download is removed and asked again', async (t) => {
  const server = await mirrors(t, { 'm1/app.dmg': FORGED, 'm2/app.dmg': FORGED, 'm3/app.dmg': NAMED });
  writeFileSync(join(server.dir, 'app.dmg.meta4'), metalink({ size: NAMED.length, sha256: sha(NAMED), urls: [1, 2, 3].map((n) => [n, `${server.url}/m${n}/app.dmg`]) }));
  const f = refusedCask(t, { url: `${server.url}/app.dmg`, sha256: sha(NAMED) });
  const r = f.run({ platform: 'darwin' });
  successful(r);
  assert.deepEqual(server.requests(), ['GET /app.dmg.meta4', 'HEAD /m1/app.dmg', 'GET /m1/app.dmg', 'HEAD /m2/app.dmg', 'GET /m2/app.dmg']);
  assert.match(r.stdout, new RegExp(`cask app: 127\\.0\\.0\\.1 holds sha256 ${sha(FORGED)}, not the cask's; not used`));
  assert.deepEqual(readdirSync(f.downloads), [], 'neither the refused download nor a partial one is left');
  assert.equal(installs(f), 2);
  assert.match(r.stdout, /::warning::ci-kit setup: the download of cask app failed its checksum \(try 1 of 3\); it is removed from Homebrew's cache and the install asked again/);
});

test('without a Metalink naming the cask\'s sha256, the refused download is removed and asked again as before', async (t) => {
  const server = await mirrors(t, { 'good/app.dmg': NAMED });
  const plain = refusedCask(t, { url: `${server.url}/plain.dmg`, sha256: sha(NAMED) });
  successful(plain.run({ platform: 'darwin' }));
  assert.deepEqual(plain.calls().filter((c) => c.name === 'brew').map((c) => c.args.join(' ')), [
    'info --json=v2 --installed --cask', 'install --cask app', 'info --json=v2 --cask app',
    '--cache', '--cache --cask app', 'install --cask app', 'list --cask app',
  ]);
  assert.equal(existsSync(plain.entry), false);
  // A Metalink of another file: its size would pick that file's mirrors, so none is asked.
  writeFileSync(join(server.dir, 'app.dmg.meta4'), metalink({ size: RERELEASED.length, sha256: sha(RERELEASED), urls: [[1, `${server.url}/good/app.dmg`]] }));
  const other = refusedCask(t, { url: `${server.url}/app.dmg`, sha256: sha(NAMED) });
  const r = other.run({ platform: 'darwin' });
  successful(r);
  assert.match(r.stdout, new RegExp(`its Metalink names sha256 ${sha(RERELEASED)} and size ${RERELEASED.length}, the cask sha256 ${sha(NAMED)}; its mirrors are not tried`));
  assert.equal(existsSync(other.entry), false);
  assert.equal(installs(other), 2);
  // A Metalink past 1 MiB is not read.
  writeFileSync(join(server.dir, 'big.dmg.meta4'), metalink({ size: NAMED.length, sha256: sha(NAMED), urls: [[1, `${server.url}/good/app.dmg`]] }) + `<!-- ${'x'.repeat(1 << 20)} -->`);
  const big = refusedCask(t, { url: `${server.url}/big.dmg`, sha256: sha(NAMED) });
  assert.match(big.run({ platform: 'darwin' }).stdout, /its Metalink is over 1048576 bytes; not read/);
  assert.equal(existsSync(big.entry), false);
  // A size past 8 GiB is not believed.
  writeFileSync(join(server.dir, 'huge.dmg.meta4'), metalink({ size: 9 * 2 ** 30, sha256: sha(NAMED), urls: [[1, `${server.url}/good/app.dmg`]] }));
  const huge = refusedCask(t, { url: `${server.url}/huge.dmg`, sha256: sha(NAMED) });
  assert.match(huge.run({ platform: 'darwin' }).stdout, new RegExp(`its Metalink names sha256 ${sha(NAMED)} and size ${9 * 2 ** 30}, the cask sha256 ${sha(NAMED)}; its mirrors are not tried`));
  assert.equal(existsSync(huge.entry), false);
  assert.deepEqual(server.requests(), ['GET /plain.dmg.meta4', 'GET /app.dmg.meta4', 'GET /big.dmg.meta4', 'GET /huge.dmg.meta4']);
});

test('a mirror URL with a line break is never asked, none is printed, and a mirror stating no length is downloaded, and cut past the Metalink\'s size', async (t) => {
  const server = await mirrors(t, { 'nolength-long/app.dmg': RERELEASED, 'nolength/app.dmg': NAMED });
  const urls = [[0, `${server.url}/x\n::error::injected`], [1, `${server.url}/x##[error]injected`], [2, `${server.url}/nolength-long/app.dmg`], [3, `${server.url}/nolength/app.dmg`]];
  writeFileSync(join(server.dir, 'app.dmg.meta4'), metalink({ size: NAMED.length, sha256: sha(NAMED), urls }));
  const f = refusedCask(t, { url: `${server.url}/app.dmg`, sha256: sha(NAMED) });
  const r = f.run({ platform: 'darwin' });
  successful(r);
  assert.doesNotMatch(r.stdout, /^::error::/m);
  assert.doesNotMatch(r.stdout + r.stderr, /##\[/);
  assert.deepEqual(server.requests(), ['GET /app.dmg.meta4', 'HEAD /x', 'HEAD /nolength-long/app.dmg', 'GET /nolength-long/app.dmg', 'HEAD /nolength/app.dmg', 'GET /nolength/app.dmg']);
  assert.match(r.stdout, /cask app: 127\.0\.0\.1 answers HTTP 404; passed over/);
  assert.match(r.stdout, new RegExp(`cask app: 127\\.0\\.0\\.1: more than the Metalink's ${NAMED.length} bytes; cut`));
  assert.equal(readFileSync(f.entry, 'utf8'), NAMED);
  assert.deepEqual(readdirSync(f.downloads), ['abc--app.dmg']);
});

test('the mirror search has one budget for the install: a cask refused after it is spent goes straight to the old retry', async (t) => {
  const server = await mirrors(t, { 'good/app.dmg': NAMED });
  writeFileSync(join(server.dir, 'app.dmg.meta4'), metalink({ size: NAMED.length, sha256: sha(NAMED), urls: [[1, `${server.url}/stall/app.dmg`], [2, `${server.url}/good/app.dmg`]] }));
  const f = fixture(t, { cask: ['app', 'other'] });
  const downloads = join(f.root, 'cache/downloads'), entries = { app: join(downloads, 'abc--app.dmg'), other: join(downloads, 'def--other.dmg') };
  mkdirSync(downloads, { recursive: true });
  for (const entry of Object.values(entries)) writeFileSync(entry, RERELEASED);
  const info = Object.fromEntries(['app', 'other'].map((token) => [token, { token, url: `${server.url}/${token}.dmg`, sha256: sha(NAMED) }]));
  state(f, { brewError: `${CHECKSUM}\nError: Cask other (2.0) reports different checksum: 11bb`, brewErrorTimes: 1, cacheRoot: join(f.root, 'cache'), cache: entries, info });
  const started = Date.now();
  const r = f.run({ platform: 'darwin' }, { CI_KIT_SETUP_MIRROR_BUDGET_S: '1' });
  successful(r);
  assert.ok(Date.now() - started < 10_000, 'the stalled mirror held the step past the budget');
  assert.deepEqual(server.requests(), ['GET /app.dmg.meta4', 'HEAD /stall/app.dmg']);
  assert.deepEqual(f.calls().filter((c) => c.name === 'brew' && c.args[0] === 'info').map((c) => c.args.join(' ')), ['info --json=v2 --installed --cask', 'info --json=v2 --cask app'], 'nothing is spawned for other once the budget is spent');
  assert.match(r.stdout, /cask app: the mirror search has spent its time/);
  assert.match(r.stdout, /cask other: the mirror search has spent its time/);
  assert.equal(existsSync(entries.app) || existsSync(entries.other), false);
  assert.match(r.stdout, /::warning::ci-kit setup: the download of cask app, other failed its checksum \(try 1 of 3\); it is removed from Homebrew's cache and the install asked again/);
});

test('a package-manager query failure is not mistaken for an empty image', (t) => {
  const f = fixture(t, { apt: ['zsh'], brew: ['hello'] }, { queryCode: 2 });
  for (const platform of ['linux', 'darwin']) {
    const r = f.run({ platform });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /presence|list|query/i);
  }
  assert.equal(f.calls().filter((c) => c.args[0] === 'install').length, 0);
});

test('failed installs name the declared packages', (t) => {
  const f = fixture(t, { apt: ['missing'], brew: ['missing'] }, { aptError: 'not found', brewError: 'not found' });
  for (const platform of ['linux', 'darwin']) {
    const r = f.run({ platform });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /missing.*not found/s);
  }
});

test('missing or failed scripts fail naming the script, before install', (t) => {
  const f = fixture(t, { script: 'setup.sh', install: 'touch installed' });
  const missing = f.run({ install: true });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /setup.sh/);
  f.script('exit 7');
  const failed = f.run({ install: true });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /setup.sh.*7/);
  assert.equal(existsSync(join(f.root, 'installed')), false);
});

test('install is opt-in and runs after the script; an install that fails twice fails the step', (t) => {
  const f = fixture(t, { script: 'setup.sh', install: 'test -f ready && printf "$CI_KIT_SETUP_MODE" >> installed && exit 9' });
  f.script('touch ready');
  successful(f.run());
  assert.equal(existsSync(join(f.root, 'installed')), false);
  const r = f.run({ install: true, mode: 'bake' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /setup.install.*9/);
  assert.equal(readFileSync(join(f.root, 'installed'), 'utf8'), 'bakebake', 'tried twice');
});

test('a failed install is retried once after the pause, with a warning, and its second success passes the step', (t) => {
  const f = fixture(t, { install: 'echo try >> tries; [ "$(wc -l < tries)" -gt 1 ] || { echo "HTTPError: Response code 504" >&2; exit 1; }', script: 'setup.sh' });
  f.script('true');
  const started = Date.now();
  const r = f.run({ install: true }, { CI_KIT_SETUP_INSTALL_RETRY_S: '1' });
  successful(r);
  assert.ok(Date.now() - started >= 1000, 'it paused before the retry');
  assert.equal(readFileSync(join(f.root, 'tries'), 'utf8'), 'try\ntry\n');
  assert.match(r.stdout, /^::warning::ci-kit setup: setup.install failed; retrying it once in 1 s \(its output above has the failure\)$/m);
  assert.match(r.stderr, /HTTPError: Response code 504/, 'the first failure streams as it happens');
});

test('the bake CLI uses the clone root, runs install after the script, and rejects unknown modes', (t) => {
  const f = fixture(t, { script: 'setup.sh', install: 'cat ready > installed' });
  f.script('printf "%s %s" "$CI" "$CI_KIT_SETUP_MODE" > ready');
  const args = [fileURLToPath(APPLY), '--mode', 'bake', '--root', f.root, '--install'];
  successful(spawnSync(process.execPath, args, { env: f.env, encoding: 'utf8', cwd: tmpdir() }));
  assert.equal(readFileSync(join(f.root, 'installed'), 'utf8'), 'true bake');
  const invalid = spawnSync(process.execPath, [fileURLToPath(APPLY), '--mode', 'typo', '--root', f.root], { env: f.env, encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /mode/);
});

test('the JavaScript action defaults to the workspace, writes outputs, and honors install true/false', (t) => {
  const f = fixture(t, { script: 'setup.sh', install: 'cat ready > installed' });
  f.script('echo ready > ready');
  const output = join(f.root, 'outputs');
  const env = { ...f.env, INPUT_ROOT: '', GITHUB_WORKSPACE: f.root, GITHUB_OUTPUT: output, CI_KIT_SETUP_HASH: 'old-image' };
  successful(spawnSync(process.execPath, [ACTION], { env, encoding: 'utf8', cwd: tmpdir() }));
  assert.equal(existsSync(join(f.root, 'installed')), false);
  assert.match(readFileSync(output, 'utf8'), /^hash=[a-f0-9]{16}\ninstalled=\nstale=true\n$/);
  successful(spawnSync(process.execPath, [ACTION], { env: { ...env, INPUT_INSTALL: 'true' }, encoding: 'utf8' }));
  assert.equal(readFileSync(join(f.root, 'installed'), 'utf8'), 'ready\n');
});

test('the action manifest uses the runner Node and a resolvable entrypoint', () => {
  const action = parse(readFileSync(new URL('../setup/action.yml', import.meta.url), 'utf8'));
  assert.equal(action.runs.using, 'node24');
  assert.ok(existsSync(new URL(`../setup/${action.runs.main}`, import.meta.url)));
  assert.equal(action.inputs.install.default, 'false');
  assert.equal(action.inputs.skip.default, '');
  assert.deepEqual(Object.keys(action.outputs).sort(), ['hash', 'installed', 'stale']);
});

test('the gates workflow applies only actual declarations and respects setup false, between tools and install', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/gates.yml', import.meta.url), 'utf8'));
  const steps = workflow.jobs.gate.steps;
  const at = steps.findIndex((s) => s.uses === 'SSFSKIM/ci-kit/setup@v1');
  assert.ok(at > steps.findIndex((s) => s.name === 'Enable pnpm'));
  assert.ok(at < steps.findIndex((s) => s.name === 'Install'));
  // The condition's operators and join have the same behavior here as GitHub's expression language; exercise it
  // against the planner's real output, including the disabled gate's setup rather than a handwritten matrix.
  const enabled = (gate) => Boolean(Function('matrix', 'join', `return (${steps[at].if});`)({ gate }, (list, sep) => (list ?? []).join(sep)));
  for (const declaration of ['', 'apt: [cowsay]', 'brew: [hello]', 'cask: [app]', 'script: setup.sh']) {
    const config = parseConfig(`version: 1\nsetup: {node: "22"${declaration ? ', ' + declaration : ''}}\ngates: [{name: yes, run: "true"}, {name: no, run: "true", setup: false}]`, { isPrivate: true });
    const [yes, no] = planOutput(config, config.gates).gates;
    assert.equal(enabled(yes), Boolean(declaration), declaration);
    assert.equal(enabled(no), false, declaration);
  }
});

test('a setup-only file produces a successful empty plan', () => {
  const config = parseConfig('version: 1\nsetup: {apt: [cowsay]}', { isPrivate: false });
  const { apt_cache: key, ...plan } = planOutput(config, config.gates);
  assert.deepEqual(plan, { gates: [], selected: [], pool: false, pool_fallback: [], note: 'no gates selected', cache_write: false, apt_warm: [] });
  assert.match(key, /^[a-f0-9]{16}$/);
});

// Offline first (gates.yml's check step asks the same question): the lists on the machine decide whether the install
// needs the mirror at all.
const aptCalls = (f) => f.calls().filter((c) => c.name === 'apt-get').map((c) => c.args);
const ACQUIRE = ['-o', 'Acquire::Retries=3', '-o', 'Acquire::http::Timeout=30', '-o', 'Acquire::https::Timeout=30'];

test('apt installs without updating its index when the lists on the machine need nothing downloaded', (t) => {
  const f = fixture(t, { apt: ['zsh', 'cowsay'] }, { dpkg: 'zsh\tinstalled\n', uris: [] });
  const r = f.run();
  successful(r);
  assert.equal(r.result.installed, 'apt:cowsay');
  assert.deepEqual(aptCalls(f), [
    ['install', '--print-uris', '-qq', '-y', '--no-install-recommends', 'cowsay'], ['install', ...ACQUIRE, '-y', '--no-install-recommends', 'cowsay'],
  ]);
  assert.match(r.stdout, /no index update/);
});

test('in a job, a download the lists here can name follows an update bounded at 120 s, and a cut-short one still installs', (t) => {
  for (const updateCode of [0, 124, 100]) {
    const f = fixture(t, { apt: ['cowsay'] }, { updateCode });
    const r = f.run();
    successful(r);
    assert.equal(r.result.installed, 'apt:cowsay', String(updateCode));
    const update = f.calls().find((c) => c.name === 'sudo' && c.args.includes('update'));
    assert.deepEqual(update.args.slice(0, 4), ['-n', 'timeout', '--kill-after=10', '120']);
    assert.deepEqual(aptCalls(f).map((a) => a[0]), ['install', 'update', 'install']);
    if (updateCode === 0) assert.doesNotMatch(r.stdout, /::warning::/);
    else assert.match(r.stdout, updateCode === 124 ? /::warning::.*did not finish in 120 s.*lists on this machine/ : /::warning::.*failed \(100\).*lists on this machine/);
  }
  // A bake has the time, and the image it builds should carry current versions.
  const bake = fixture(t, { apt: ['cowsay'] });
  successful(bake.run({ mode: 'bake' }));
  assert.equal(bake.calls().find((c) => c.name === 'sudo' && c.args.includes('update')).args[1], bake.env.CI_KIT_SETUP_APT_GET);
});

test('a name the lists here do not know (none, or too old) follows an unbounded update, whose failure fails the step', (t) => {
  const f = fixture(t, { apt: ['cowsay'] }, { unknown: 'cowsay' });
  const r = f.run();
  successful(r);
  const update = f.calls().find((c) => c.name === 'sudo' && c.args.includes('update'));
  assert.equal(update.args[1], f.env.CI_KIT_SETUP_APT_GET, 'no bound: there is no install without it');
  assert.deepEqual(aptCalls(f).map((a) => a[0]), ['install', 'update', 'install']);
  assert.match(r.stdout, /Unable to locate package cowsay/);
  const failing = fixture(t, { apt: ['cowsay'] }, { unknown: 'cowsay', updateCode: 100 });
  const failed = failing.run();
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /apt update for cowsay failed/);
  assert.equal(aptCalls(failing).length, 2, 'no install after it');
});

test('installed apt providers satisfy virtual names, including versioned Provides, without update or install', (t) => {
  const f = fixture(t, { apt: ['awk', 'libasound2'] }, {
    dpkg: 'mawk\tinstalled\tawk\nlibasound2t64\tinstalled\tlibasound2 (= 1.2.11-1), libasound2-virtual\n',
  });
  const r = f.run();
  successful(r);
  assert.equal(r.result.installed, '');
  assert.deepEqual(f.calls().map((c) => c.name), ['dpkg-query']);
  assert.ok(f.calls()[0].args.some((arg) => arg.includes('${Provides}')));
  assert.match(r.stdout, /installed nothing/);
});

test('residual apt provider configuration does not satisfy its virtual names', (t) => {
  const f = fixture(t, { apt: ['awk'] }, { dpkg: 'mawk\tconfig-files\tawk\n' });
  const r = f.run();
  successful(r);
  assert.equal(r.result.installed, 'apt:awk');
});

const pkgconf = {
  name: 'pkgconf', full_name: 'pkgconf', tap: 'homebrew/core', aliases: ['pkg-config'], oldnames: ['old-pkgconf'],
  installed: [{ version: '2.1.0', used_options: [], built_as_bottle: true, poured_from_bottle: true, runtime_dependencies: [], installed_as_dependency: false, installed_on_request: true }],
  versions: { stable: '2.4.3', head: 'HEAD', bottle: true }, outdated: true,
};

test('Homebrew aliases and old names of an outdated installed formula and cask cause no upgrade', (t) => {
  const f = fixture(t, { brew: ['pkgconf', 'pkg-config', 'old-pkgconf', 'homebrew/core/pkg-config'], cask: ['new-app', 'old-app', 'homebrew/cask/old-app'] }, {
    formulae: [pkgconf],
    casks: [{ token: 'new-app', full_token: 'new-app', tap: 'homebrew/cask', old_tokens: ['old-app'], installed: '1.0', version: '2.0', outdated: true }],
  });
  const r = f.run({ platform: 'darwin' });
  successful(r);
  assert.equal(r.result.installed, '');
  assert.deepEqual(f.calls().map((c) => [c.name, c.args]), [
    ['brew', ['info', '--json=v2', '--installed', '--formula']],
    ['brew', ['info', '--json=v2', '--installed', '--cask']],
  ]);
});

test('an unknown Homebrew name stays missing while an installed alias in the same list stays untouched', (t) => {
  const f = fixture(t, { brew: ['pkg-config', 'no-such-name'] }, {
    formulae: [pkgconf], brewError: 'No available formula with the name "no-such-name"',
  });
  const r = f.run({ platform: 'darwin' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /No available formula with the name "no-such-name"/);
  assert.deepEqual(f.calls().filter((c) => c.args[0] === 'install').map((c) => c.args), [['install', 'no-such-name']]);
});

test('Homebrew qualified aliases retain their tap identity', (t) => {
  const f = fixture(t, { brew: ['owner/tap/tool-alias', 'tool-alias', 'other/tap/tool-alias'] }, {
    formulae: [{ name: 'tool', full_name: 'owner/tap/tool', tap: 'owner/tap', aliases: ['tool-alias'], oldnames: [], installed: [{ version: '1.0' }], outdated: false }],
  });
  const r = f.run({ platform: 'darwin' });
  successful(r);
  assert.equal(r.result.installed, 'brew:other/tap/tool-alias');
});
