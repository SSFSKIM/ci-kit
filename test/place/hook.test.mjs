// The PreToolUse hook: hooks/place.sh, which starts Node only for a candidate, and what it runs (place/cli.mjs hook),
// with place/consider.mjs beneath it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { consider } from '../../place/consider.mjs';
import { openStore } from '../../place/store.mjs';

const HOOK = fileURLToPath(new URL('../../hooks/place.sh', import.meta.url));
const CLI = fileURLToPath(new URL('../../place/cli.mjs', import.meta.url));
const event = (command) => JSON.stringify({ session_id: 's', cwd: tmpdir(), hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, description: 'x' }, tool_use_id: 'c' });

function rig(t, mode) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-kit-place-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bin'));
  // a stand-in for Node: it says it ran, with what, and answers
  writeFileSync(join(dir, 'bin', 'node'), `#!/bin/bash\n{ echo "$2 $3"; cat; } >"${dir}/ran.tmp"; mv "${dir}/ran.tmp" "${dir}/ran"; echo answer\n`);
  chmodSync(join(dir, 'bin', 'node'), 0o755);
  if (mode) writeFileSync(join(dir, 'settings'), `${mode}\n`);
  const env = { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, HOME: dir, OSTYPE: 'darwin', CI_KIT_PLACEMENT: join(dir, 'settings') };
  const ran = () => (existsSync(join(dir, 'ran')) ? readFileSync(join(dir, 'ran'), 'utf8') : null);
  return { ran, run: (command, more = {}) => spawnSync(HOOK, { input: event(command), encoding: 'utf8', env: { ...env, ...more } }) };
}

test('an ordinary command starts no Node, and nor does one off macOS or with the mode off', (t) => {
  const enforce = rig(t, 'mode enforce');
  const ordinary = ['git status', 'ls ~/notsc/x', 'cat vitest.config.ts', 'python3 - <<E\nmake_next(go)\nE', 'echo "what to do next, and where to go"', 'swift --version', 'cargo', 'ls maker makes'];
  for (const command of ordinary) {
    const r = enforce.run(command);
    assert.deepEqual([r.status, r.stdout, enforce.ran()], [0, '', null], command);
  }
  assert.equal(enforce.run('tsc -p .', { OSTYPE: 'linux-gnu' }).stdout, '');
  const off = rig(t, 'mode off');
  assert.deepEqual([off.run('tsc -p .').stdout, off.ran()], ['', null]);
});

test('every shape of a heavy command is a candidate', (t) => {
  const { run } = rig(t, 'mode enforce');
  const heavy = ['tsc', 'cd x\ntsc -p .', 'a;eslint .', '(vitest run)', 'npx vitest run', 'nice ./node_modules/.bin/tsc -b', 'pnpm typecheck', 'npm test', 'cargo +nightly build', 'cmake --build b', 'ninja -C b',
    'python3 -m pytest', 'Scripts/swift-low test', 'bash -c "make"', 'node --import x --test a.test.mjs', 'electron-vite build', 'ffmpeg -i a b', 'uv run manim -ql a.py', 'make', '\tplaywright test', 'tsc\nls', '"$r/node_modules/.bin/vitest" run'];
  for (const command of heavy) assert.equal(run(command).stdout, 'answer\n', command);
});

test('enforcing waits for the answer; observing says nothing and does not wait; both hand over the event and the session', async (t) => {
  const enforce = rig(t, 'mode enforce o/r');
  assert.equal(enforce.run('tsc').stdout, 'answer\n');
  assert.equal(enforce.ran(), `hook ${process.pid}\n${event('tsc')}\n`);
  const observe = rig(t);
  const r = observe.run('tsc');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  for (let i = 0; i < 200 && observe.ran() === null; i++) await new Promise((done) => setTimeout(done, 50));
  assert.equal(observe.ran(), `hook ${process.pid}\n${event('tsc')}\n`);
});

test('whatever fails lets the command run', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-kit-place-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CI_KIT_PLACEMENT: join(dir, 'settings'), CI_KIT_PLACEMENT_STATE: join(dir, 'state') };
  writeFileSync(join(dir, 'settings'), 'mode enforce\n');
  const cli = (input, more = {}) => spawnSync(process.execPath, [CLI, 'hook'], { input, encoding: 'utf8', env: { ...env, ...more } });
  // no JSON; no command; a machine whose tools are missing; a state directory that cannot be made
  for (const r of [cli('{'), cli('{}'), cli(event('tsc'), { PATH: '/nowhere' }), cli(event('tsc'), { CI_KIT_PLACEMENT_STATE: '/dev/null/x' })]) assert.deepEqual([r.status, r.stdout], [0, '']);
  assert.match(readFileSync(join(dir, 'state', 'errors.jsonl'), 'utf8'), /JSON/);
  // no Node at all
  const bare = spawnSync(HOOK, { input: event('tsc'), encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: dir, OSTYPE: 'darwin', CI_KIT_PLACEMENT: join(dir, 'settings'), CI_KIT_PLACEMENT_STATE: '/dev/null/x' } });
  assert.deepEqual([bare.status, bare.stdout], [0, '']);
});

const room = (available_mb) => ({
  machine: async () => ({ available_mb, decompress_mb_s: 0, swapout_mb_s: 0, load: 2, cores: 10 }), processes: async () => [], mini: async () => null,
});

test('two sessions deciding at once: the second counts the first', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-kit-place-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  const ask = (owner) => consider('tsc -p .', { cwd: dir, owner, store, admit: true, read: room(7000) });
  const places = (await Promise.all([ask(1), ask(2), ask(3)])).map((found) => found.heavy[0].decision.place);
  assert.deepEqual(places.sort(), ['here', 'wait', 'wait']);
  assert.equal(store.readJson('admitted.json').length, 1);
});

test('an admitted job is counted until it is seen running, and then for what it holds', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-kit-place-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  await consider('tsc -p .', { cwd: dir, owner: 7, store, admit: true, read: room(7000) });
  const start = Date.now() / 1000;
  const procs = [{ pid: 7, ppid: 1, start: 1, mb: 1, peak_mb: 1, cpu: 0, cwd: dir, argv: ['claude'] }, { pid: 8, ppid: 7, start, mb: 4700, peak_mb: 4700, cpu: 0, cwd: dir, argv: ['tsc', '-p', '.'] }];
  const found = await consider('tsc -p .', { cwd: dir, owner: 9, store, read: { ...room(7000), processes: async () => procs } });
  assert.equal(found.heavy[0].decision.place, 'here');
});

test('the mini is asked only when nothing cheaper answers', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-kit-place-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.git'));
  mkdirSync(join(dir, '.github'));
  writeFileSync(join(dir, '.github', 'ci-kit-placement.yml'), 'jobs:\n  app: { mini: "gate app" }\n  unit: { linux: "gate unit", mini: "gate unit-mac" }\n');
  const asked = [];
  const read = (mb) => ({ ...room(mb), mini: async (host) => (asked.push(host), { room: true, why: 'has room' }) });
  const place = async (command, mb) => (await consider(command, { cwd: dir, store: openStore(join(dir, 's')), host: 'm', read: read(mb) })).heavy[0].decision.place;
  assert.equal(await place('vitest run', 1000), 'linux');
  assert.equal(await place('electron-builder', 9000), 'here');
  assert.deepEqual(asked, []);
  assert.equal(await place('electron-builder', 1000), 'mini');
  assert.deepEqual(asked, ['m']);
});
