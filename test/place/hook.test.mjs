// The PreToolUse hook: hooks/place.sh, which starts Node only for a candidate, and what it runs (place/cli.mjs hook),
// with place/consider.mjs beneath it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { consider } from '../../place/consider.mjs';
import { openStore } from '../../place/store.mjs';

const HOOK = fileURLToPath(new URL('../../hooks/place.sh', import.meta.url));
const CLI = fileURLToPath(new URL('../../place/cli.mjs', import.meta.url));
const event = (command) => JSON.stringify({ session_id: 's', cwd: tmpdir(), hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, description: 'x' }, tool_use_id: 'c' });

const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-kit-place-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const script = (path, body) => {
  writeFileSync(path, `#!/bin/bash\n${body}\n`);
  chmodSync(path, 0o755);
};
const until = async (what) => {
  for (let i = 0; i < 400 && !what(); i++) await new Promise((done) => setTimeout(done, 50));
};

// The hook with a stand-in for Node, which notes each call (its arguments, whether its input is a file, the input) and
// answers, once the file `go` is there if `held`. Held, it ends by itself: with the test's directory, or in 30 s.
function rig(t, mode, { held = false } = {}) {
  const dir = temp(t);
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'ran'));
  script(join(dir, 'bin', 'node'), `out="${dir}/ran/$$"; { echo "\${*:2}"; if [[ -f /dev/stdin ]]; then echo file; else echo pipe; fi; cat; } >"$out.tmp"; mv "$out.tmp" "$out.call"
${held ? `for ((i = 0; i < 300; i++)); do [[ -d "${dir}/ran" && ! -e "${dir}/go" ]] || break; sleep 0.1; done` : ''}
echo answer`);
  // Linux has the same tool under another name
  if (process.platform !== 'darwin') script(join(dir, 'bin', 'lockf'), 'exec flock -n -E 75 "$5" "${@:6}"');
  if (mode) writeFileSync(join(dir, 'settings'), `${mode}\n`);
  const env = { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, HOME: dir, OSTYPE: 'darwin', CI_KIT_PLACEMENT: join(dir, 'settings') };
  const state = join(dir, '.local', 'state', 'ci-kit', 'placement');
  const calls = () => readdirSync(join(dir, 'ran')).filter((name) => name.endsWith('.call')).map((name) => {
    const [args, from, ...input] = readFileSync(join(dir, 'ran', name), 'utf8').split('\n');
    return { args, from, input: input.join('\n') };
  });
  return { dir, state, calls, run: (command, more = {}) => spawnSync(HOOK, { input: event(command), encoding: 'utf8', timeout: 30_000, env: { ...env, ...more } }) };
}

test('an ordinary command starts no Node, and nor does one off macOS or with the mode off', (t) => {
  const enforce = rig(t, 'mode enforce');
  const ordinary = ['git status', 'ls ~/notsc/x', 'cat vitest.config.ts', 'python3 - <<E\nmake_next(go)\nE', 'echo "what to do next, and where to go"', 'swift --version', 'cargo', 'ls maker makes'];
  for (const command of ordinary) {
    const r = enforce.run(command);
    assert.deepEqual([r.status, r.stdout, enforce.calls()], [0, '', []], command);
  }
  assert.equal(enforce.run('tsc -p .', { OSTYPE: 'linux-gnu' }).stdout, '');
  const off = rig(t, 'mode off');
  assert.deepEqual([off.run('tsc -p .').stdout, off.calls()], ['', []]);
});

test('every shape of a heavy command is a candidate', (t) => {
  const { run } = rig(t, 'mode enforce');
  const heavy = ['tsc', 'cd x\ntsc -p .', 'a;eslint .', '(vitest run)', 'npx vitest run', 'nice ./node_modules/.bin/tsc -b', 'pnpm typecheck', 'npm test', 'cargo +nightly build', 'cmake --build b', 'ninja -C b',
    'python3 -m pytest', 'Scripts/swift-low test', 'bash -c "make"', 'node --import x --test a.test.mjs', 'electron-vite build', 'ffmpeg -i a b', 'uv run manim -ql a.py', 'make', '\tplaywright test', 'tsc\nls', '"$r/node_modules/.bin/vitest" run'];
  // and every tool the classifier knows
  const { tools } = JSON.parse(readFileSync(new URL('../../place/tools.json', import.meta.url), 'utf8'));
  for (const [name, { only, needs }] of Object.entries(tools)) heavy.push(`${name} ${only?.[0] ?? needs?.[0] ?? 'x'}`);
  for (const command of heavy) assert.equal(run(command).stdout, 'answer\n', command);
});

test('an ordinary command starts no other program at all', (t) => {
  const { dir, run } = rig(t, 'mode observe');
  script(join(dir, 'bin', 'cat'), `echo x >>"${dir}/started"; exec /bin/cat`);
  assert.equal(run('git status').status, 0);
  // Linux cannot open a socket at /dev/stdin, which is what a hook has there, so there it falls back on cat
  if (process.platform === 'darwin') assert.equal(existsSync(join(dir, 'started')), false);
});

test('enforcing waits for the answer, which has the event and the session', (t) => {
  const { run, calls } = rig(t, 'mode enforce o/r');
  assert.equal(run('tsc').stdout, 'answer\n');
  assert.deepEqual(calls(), [{ args: `hook enforce ${process.pid}`, from: 'pipe', input: event('tsc') }]);
});

test('observing says nothing and is gone before the answer; a command of any size stays off the disk', async (t) => {
  const { dir, run, calls } = rig(t, null, { held: true });
  const long = `tsc; echo '${'x'.repeat(300_000)}'`;
  const r = run(long); // returns, though Node is held and would keep any output it had been given open
  assert.deepEqual([r.status, r.signal, r.stdout, r.stderr], [0, null, '', '']);
  await until(() => calls().length > 0);
  assert.deepEqual(calls().map(({ args, from, input }) => [args, from, input === event(long)]), [[`hook observe ${process.pid}`, 'pipe', true]]);
  writeFileSync(join(dir, 'go'), '');
});

test('three at a time: the rest start no Node, wait for nothing and are counted', async (t) => {
  const { dir, state, run, calls } = rig(t, null, { held: true });
  const dropped = () => (existsSync(join(state, 'dropped.jsonl')) ? readFileSync(join(state, 'dropped.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  for (let i = 0; i < 8; i++) assert.equal(run('tsc').status, 0);
  await until(() => dropped().length === 5 && calls().length === 3);
  assert.deepEqual([calls().length, dropped().length], [3, 5]);
  assert.ok(dropped().every(({ at }) => Math.abs(at - Date.now()) < 120_000));
  writeFileSync(join(dir, 'go'), '');
  await new Promise((done) => setTimeout(done, 1000));
  run('tsc'); // the slots are free again
  await until(() => calls().length === 4);
  assert.equal(calls().length, 4);
  const said = spawnSync(process.execPath, [CLI, 'report'], { encoding: 'utf8', env: { ...process.env, CI_KIT_PLACEMENT_STATE: state } }).stdout;
  assert.match(said, /5 candidates dropped while others were being weighed/);
});

test('whatever fails lets the command run, and leaves a code, not what was said', (t) => {
  const dir = temp(t);
  const env = { ...process.env, CI_KIT_PLACEMENT: join(dir, 'settings'), CI_KIT_PLACEMENT_STATE: join(dir, 'state') };
  writeFileSync(join(dir, 'settings'), 'mode enforce\n');
  const cli = (input, more = {}) => spawnSync(process.execPath, [CLI, 'hook', 'enforce', '1'], { input, encoding: 'utf8', env: { ...env, ...more } });
  // no JSON; no command; a machine whose tools are missing; a state directory that cannot be made
  for (const r of [cli('s3cret{'), cli('{}'), cli(event('tsc'), { PATH: '/nowhere' }), cli(event('tsc'), { CI_KIT_PLACEMENT_STATE: '/dev/null/x' })]) assert.deepEqual([r.status, r.stdout], [0, '']);
  const errors = readFileSync(join(dir, 'state', 'errors.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(errors.map(({ at, ...rest }) => rest), [{ code: 'SyntaxError' }, { code: 'ENOENT' }]);
  // no Node at all
  const bare = spawnSync(HOOK, { input: event('tsc'), encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: dir, OSTYPE: 'darwin', CI_KIT_PLACEMENT: join(dir, 'settings'), CI_KIT_PLACEMENT_STATE: '/dev/null/x' } });
  assert.deepEqual([bare.status, bare.stdout], [0, '']);
});

test('nothing written in a command reaches a file of ours', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = temp(t);
  const state = join(dir, 'state');
  const env = { ...process.env, CI_KIT_PLACEMENT: join(dir, 'settings'), CI_KIT_PLACEMENT_STATE: state };
  const command = "# place:here s3cret reason\nTOKEN=s3cret npx tsc -p s3cret; curl -H 's3cret'";
  for (const mode of ['observe', 'enforce']) spawnSync(process.execPath, [CLI, 'hook', mode, String(process.pid)], { input: event(command), encoding: 'utf8', env });
  const [entry] = readFileSync(join(state, 'decisions.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(entry.kept, true);
  // docs/placement.md lists these; a field added here is one to add there
  const fields = (value, at = '') => (Array.isArray(value) ? value.flatMap((v) => fields(v, at)) : value !== null && typeof value === 'object' ? Object.entries(value).flatMap(([key, v]) => fields(v, `${at}.${key}`)) : [at.slice(1)]);
  const known = ['at', 'ms', 'session', 'call', 'mode', 'refused', 'kept', ...['available_mb', 'decompress_mb_s', 'swapout_mb_s', 'load', 'cores'].map((f) => `machine.${f}`), ...['kind', 'mb', 'peak_mb'].map((f) => `running.${f}`),
    ...['repo', 'kind', 'tool', 'enforced', 'peak_mb', 'cores', 'seconds', 'seen', 'place', 'mini'].map((f) => `jobs.${f}`), ...['code', 'mb_s', 'load', 'cores', 'budget_mb', 'others', 'kept'].map((f) => `jobs.reason.${f}`)];
  assert.deepEqual(fields(entry).filter((field) => !known.includes(field)), []);
  for (const name of readdirSync(state).filter((n) => !n.endsWith('.lock'))) assert.doesNotMatch(readFileSync(join(state, name), 'utf8'), /s3cret/, name);
});

// consider() on a machine made up for the test
const room = (available_mb, procs = []) => ({
  machine: async () => ({ available_mb, decompress_mb_s: 0, swapout_mb_s: 0, load: 2, cores: 10 }), processes: async () => procs, mini: async () => null,
});
const all = () => true;
const proc = (pid, ppid, start, mb, ...argv) => ({ pid, ppid, start, mb, peak_mb: mb, cpu: 0, cwd: '/', argv });
const place = (found) => found.heavy[0].decision.place;

test('two sessions deciding at once: the second counts the first', async (t) => {
  const dir = temp(t);
  const store = openStore(dir);
  const ask = (owner) => consider('tsc -p .', { cwd: dir, owner, store, admit: true, enforces: all, read: room(7000) });
  assert.deepEqual((await Promise.all([ask(1), ask(2), ask(3)])).map(place).sort(), ['here', 'wait', 'wait']);
  assert.equal(store.readJson('admitted.json').length, 1);
});

test('the readings are taken one decision at a time', async (t) => {
  const dir = temp(t);
  let now = 0;
  let most = 0;
  const processes = async () => {
    most = Math.max(most, ++now);
    await new Promise((done) => setTimeout(done, 40));
    now--;
    return [];
  };
  await Promise.all([1, 2, 3].map((owner) => consider('tsc', { cwd: dir, owner, store: openStore(dir), read: { ...room(7000), processes } })));
  assert.equal(most, 1);
});

test('an admitted job is counted until it is seen running, and then for what it holds', async (t) => {
  const dir = temp(t);
  const store = openStore(dir);
  await consider('tsc -p .', { cwd: dir, owner: 7, store, admit: true, read: room(7000) });
  const procs = [proc(7, 1, 1, 1, 'claude'), proc(8, 7, Date.now() / 1000, 4700, 'tsc', '-p', '.')];
  assert.equal(place(await consider('tsc -p .', { cwd: dir, owner: 9, store, admit: true, read: room(7000, procs) })), 'here');
  assert.deepEqual(store.readJson('admitted.json').map((call) => call.owner), [9]);
});

// Observing, the command is not waiting: session 7 called the hook (20, whose process here is 21) at 1000.2, and its tsc
// (8) began at 1000.5
const observed = (mb, ...more) => [proc(7, 1, 1, 1, 'claude'), proc(20, 7, 1000.2, 1, '/bin/bash', 'place.sh'), proc(21, 20, 1002, 40, 'node', 'cli.mjs'), proc(8, 7, 1000.5, mb, 'tsc', '-p', '.'), ...more];

test('a job already started when it is weighed is charged once, whatever it holds by then', async (t) => {
  const dir = temp(t);
  const weigh = (read, more) => consider('tsc -p .', { cwd: dir, owner: 7, asker: 21, started: true, store: openStore(dir), read, ...more });
  for (const mb of [0, 2000, 4700]) assert.equal(place(await weigh(room(7000 - mb, observed(mb)))), 'here', `${mb} MB in`);
  // the same reading while the command waits: that tsc is another's
  assert.equal(place(await weigh(room(7000, observed(0)), { started: false })), 'wait');
  // the session's earlier one, and another session's, are still charged
  assert.equal(place(await weigh(room(7000, [...observed(0), proc(9, 7, 999, 0, 'tsc', '-b')]))), 'wait');
  assert.equal(place(await weigh(room(7000, [...observed(0), proc(9, 1, 1001, 0, 'tsc', '-b')]))), 'wait');
});

test('nor is it charged again to the next decision: not admitted when seen running, else let go once it is', async (t) => {
  const dir = temp(t);
  const store = openStore(dir);
  const weigh = (procs) => consider('tsc -p .', { cwd: dir, owner: 7, asker: 21, started: true, admit: true, store, read: room(7000, procs) });
  await weigh(observed(100));
  assert.deepEqual(store.readJson('admitted.json', []), []);
  // it is still on its way: `pnpm install && tsc`
  await weigh(observed(0).filter((p) => p.pid !== 8));
  assert.equal(store.readJson('admitted.json').length, 1);
  // began before the decision was made, which is no reason to miss it
  const next = await consider('tsc -p .', { cwd: dir, owner: 5, store, admit: true, enforces: all, read: room(2400, [...observed(4600), proc(5, 1, 1, 1, 'claude')]) });
  assert.equal(next.heavy[0].decision.reason.budget_mb, 1300);
  assert.deepEqual(store.readJson('admitted.json'), []);
});

test('an older call that was never seen running does not claim the job of this one, and an expired one counts for nothing', async (t) => {
  const dir = temp(t);
  const store = openStore(dir);
  const weigh = async (age) => {
    store.writeJson('admitted.json', [{ owner: 7, began: 900, kinds: ['typecheck'], at: Date.now() - age, peak_mb: 4700 }]);
    const found = await consider('tsc -p .', { cwd: dir, owner: 7, asker: 21, started: true, admit: true, store, read: room(7000, observed(0)) });
    return [place(found), found.running.length, store.readJson('admitted.json').length];
  };
  assert.deepEqual(await weigh(10_000), ['wait', 0, 1]); // still on its way, beside this one
  assert.deepEqual(await weigh(100_000), ['here', 0, 0]);
});

test('the mini is asked only when nothing cheaper answers', async (t) => {
  const dir = temp(t);
  mkdirSync(join(dir, '.git'));
  mkdirSync(join(dir, '.github'));
  writeFileSync(join(dir, '.github', 'ci-kit-placement.yml'), 'jobs:\n  app: { mini: "gate app" }\n  unit: { linux: "gate unit", mini: "gate unit-mac" }\n');
  const asked = [];
  const read = (mb) => ({ ...room(mb), mini: async (host) => (asked.push(host), { room: true, code: 'ready' }) });
  const where = async (command, mb) => place(await consider(command, { cwd: dir, store: openStore(join(dir, 's')), host: 'm', read: read(mb) }));
  assert.equal(await where('vitest run', 1000), 'linux');
  assert.equal(await where('electron-builder', 9000), 'here');
  assert.deepEqual(asked, []);
  assert.equal(await where('electron-builder', 1000), 'mini');
  assert.deepEqual(asked, ['m']);
});

test('each job is its own repo\'s: its estimate, its gates and whether it is enforced', async (t) => {
  const dir = temp(t);
  for (const name of ['a', 'b']) {
    mkdirSync(join(dir, name, '.git'), { recursive: true });
    mkdirSync(join(dir, name, '.github'));
    writeFileSync(join(dir, name, '.github', 'ci-kit-placement.yml'), `jobs:\n  typecheck: { linux: "gate ${name}", peak_mb: ${name === 'a' ? 2000 : 3000} }\n`);
  }
  const ask = (command, enforced) => consider(command, { cwd: join(dir, 'a'), store: openStore(join(dir, 's')), enforces: (repo) => repo === enforced, read: room(1500) });
  const both = 'tsc -p . && cd ../b && tsc -p . && tsc -p other';
  const found = await ask(both, 'b');
  assert.deepEqual(found.heavy.map(({ repo, enforced, estimate, decision }) => [repo, enforced, estimate.peak_mb, decision.command]), [['a', false, 2000, 'gate a'], ['b', true, 3000, 'gate b']]);
  assert.equal(found.refused, true);
  assert.equal((await ask(both, 'c')).refused, false);
  assert.equal((await ask('tsc -p .', 'b')).refused, false);
});
