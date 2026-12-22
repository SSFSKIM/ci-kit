// place/classify.mjs: which heavy jobs a command starts on this machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, classifyProcess, keptHere } from '../../place/classify.mjs';

const files = {
  '/repo/package.json': JSON.stringify({ scripts: { typecheck: 'tsc -p a.json && tsc -p b.json', test: 'vitest run', lint: 'eslint .', dev: 'vite', gates: 'pnpm lint && pnpm test' } }),
  '/repo/tools/check.sh': '#!/bin/bash\ncd "$(dirname "$0")"\ncargo clippy\n',
};
const kinds = (command, options = {}) => classify(command, { cwd: '/repo', env: { HOME: '/home/u' }, readText: (path) => files[path] ?? null, ...options }).map((job) => job.kind);

const table = [
  // the tool itself, under what usually comes before it
  ['tsc -p .', 'typecheck'],
  ['cd app && FOO=1 nice -n 10 ./node_modules/.bin/tsc --noEmit', 'typecheck'],
  ['timeout -k 5 600 pnpm exec tsc -p x', 'typecheck'],
  ['NODE_OPTIONS=--max-old-space-size=8192 npx -y tsc', 'typecheck'],
  ['bash -lc "cd x; cargo build"', 'rust'],
  ['python3 -m pytest -q -n 4', 'unit'],
  ['uv run --with x pytest tests/test_a.py', 'unit-file'],
  ['for f in a b; do ffmpeg -i $f out/$f.mp4; done', 'render'],
  ['cargo +nightly test', 'rust'],
  ['cmake --preset release && cmake --build build -j8', 'native'],
  ['xcrun swift build', 'swift'],
  ['electron-vite build && electron-builder --mac dir', 'bundle app'],
  // one file, against a whole suite
  ['vitest run src/a.test.ts --project node -t "x y"', 'unit-file'],
  ['vitest run src/', 'unit'],
  ['vitest run', 'unit'],
  ['eslint src/a.ts src/b.ts', 'lint-file'],
  ['node --test test/a.test.mjs', 'unit-file'],
  ['node --test "test/**/*.test.mjs"', 'unit'],
  // a package's scripts, read
  ['pnpm typecheck', 'typecheck typecheck'],
  ['npm run lint 2>&1 | tail', 'lint'],
  ['pnpm test src/a.test.ts', 'unit-file'],
  ['pnpm run gates', 'lint unit'],
  ['pnpm -C /repo test', 'unit'],
  ['pnpm dev', ''],
  ['npm install', ''],
  // wrappers and scripts of the repo's own
  ['~/bin/with-lock.sh nice npx vitest run a.test.ts', 'unit-file'],
  ['python3 -I run-one.py cargo test -p x', 'rust'],
  ['Scripts/swift-low test --filter X', 'swift'],
  ['bash tools/check.sh', 'rust'],
  ["cat > /tmp/x.sh <<'E'\nvitest run\nE\nbash /tmp/x.sh", 'unit'],
  // light uses, mentions, and other machines
  ['tsc --version', ''],
  ['cargo fmt && cargo metadata', ''],
  ['cmake --preset release', ''],
  ['ffmpeg -i a.mp4 -frames:v 1 a.png', ''],
  ['ffmpeg -i a.png -i b.png -filter_complex hstack ab.png', ''],
  ['ffmpeg -i frame%04d.png a.mp4', 'render'],
  ['$PY -m reel narrate make', ''],
  ['$PY -m pytest -q', 'unit'],
  ['playwright install chromium', ''],
  ['bash -n tools/check.sh', ''],
  ['grep -rn "tsc -p" . | head; which vitest; pgrep -f cargo', ''],
  ['git commit -m "vitest run, then cargo build"', ''],
  ["python3 - <<'E'\ntsc -p .\nE", ''],
  ['ssh host "cd x && cargo build"', ''],
  ["ssh host bash <<'E'\ncargo build\nE", ''],
  ['tools/remote host "cmake --build ."', ''],
  ['ci-gate --gates static', ''],
];
for (const [command, expected] of table) {
  test(`${JSON.stringify(command)} -> ${expected || 'nothing'}`, () => assert.equal(kinds(command).join(' '), expected));
}

test('the repo\'s own words: a program that is a tool, and one that runs its arguments elsewhere', () => {
  assert.deepEqual(kinds('./tools/ts -p .', { toolsAt: () => ({ aliases: { 'tools/ts': 'tsc' } }) }), ['typecheck']);
  assert.deepEqual(kinds('tools/remote host cargo build', { toolsAt: () => ({ remote: ['tools/remote'] }) }), []);
  // of the repo the command has gone to
  const toolsAt = (dir) => (dir === '/other' ? { aliases: { 'tools/ts': 'tsc' } } : {});
  assert.deepEqual(kinds('tools/ts -p .; cd ../other && tools/ts -p .', { toolsAt }), ['typecheck']);
});

test('the directory a command goes to first', () => {
  assert.equal(classify('cd ../other && tsc', { cwd: '/repo', env: {}, readText: () => null })[0].cwd, '/other');
});

test('place:here in a comment keeps the job; elsewhere it is text', () => {
  for (const command of ['# place:here the profile is on this Mac\ntsc', 'tsc # place:here']) assert.equal(keptHere(command), true);
  for (const command of ['echo "# place:here x"; tsc', 'tsc']) assert.equal(keptHere(command), false);
});

test('a script that calls itself over and over is read for a moment, not for minutes', () => {
  const again = `${'bash /r/x.sh\n'.repeat(400)}tsc\n`;
  const start = Date.now();
  classify('bash /r/x.sh', { cwd: '/r', env: {}, readText: () => again });
  assert.ok(Date.now() - start < 5000);
});

// What is seen of one kind of job is what the next of that kind is expected to take, so a command and the process it
// starts must be read as the same kind: [command, the process's argv]
const seen = [
  ['node --test one.test.mjs', ['node', '--test', 'one.test.mjs'], 'unit-file'],
  ['node --import ./x.mjs --test one.test.mjs', ['node', '--import', './x.mjs', '--test', 'one.test.mjs'], 'unit-file'],
  ['node --test test/', ['node', '--test', 'test/'], 'unit'],
  ['node --test', ['node', '--test'], 'unit'],
  ['bun test a.test.ts', ['bun', 'test', 'a.test.ts'], 'unit-file'],
  ['bun test', ['/x/bun', 'test'], 'unit'],
  ['npx vitest run a.test.ts', ['node', '/r/node_modules/.bin/vitest', 'run', 'a.test.ts'], 'unit-file'],
  ['npx vitest run', ['node', '/r/node_modules/vitest/vitest.mjs', 'run'], 'unit'],
  ['python3 -B -m pytest a_test.py', ['/x/Python', '-B', '-m', 'pytest', 'a_test.py'], 'unit-file'],
  ['uv run pytest', ['/v/bin/python3', '/v/bin/pytest'], 'unit'],
  ['npx jest a.test.js', ['node', '/r/node_modules/jest/bin/jest.js', 'a.test.js'], 'unit-file'],
  ['npx eslint a.ts', ['node', '/r/node_modules/eslint/bin/eslint.js', 'a.ts'], 'lint-file'],
  ['npx eslint .', ['node', '/r/node_modules/eslint/bin/eslint.js', '.'], 'lint'],
  ['npx tsc', ['node', '/r/node_modules/typescript/bin/tsc'], 'typecheck'],
  ['npx playwright test a.spec.ts', ['node', '/r/node_modules/@playwright/test/cli.js', 'test', 'a.spec.ts'], 'e2e'],
  ['npx vite build', ['node', '/r/node_modules/vite/bin/vite.js', 'build'], 'bundle'],
  ['npx electron-builder', ['node', '/r/node_modules/electron-builder/cli.js'], 'app'],
  ['swift test', ['/x/usr/bin/swift-test'], 'swift'],
  ['cargo test one', ['/x/cargo', 'test', 'one'], 'rust'],
  ['cmake --build b', ['cmake', '--build', 'b'], 'native'],
  ['python3 -m manim a.py', ['python3', '-m', 'manim', 'a.py'], 'render'],
  ['ffmpeg -i a.mp4 b.mp4', ['ffmpeg', '-i', 'a.mp4', 'b.mp4'], 'render'],
];
for (const [command, argv, kind] of seen) {
  test(`${command}: the same kind proposed and seen running`, () => {
    assert.deepEqual([kinds(command).join(), classifyProcess(argv)?.kind], [kind, kind]);
  });
}

test('names the shell has yet to widen are not a few files', () => {
  for (const command of ['vitest run src/{a,b,c,d}.test.ts', 'node --test test/*.test.mjs', 'pytest "$F"']) assert.deepEqual(kinds(command), ['unit'], command);
  assert.deepEqual(kinds('vitest run "${dir}/a.test.ts"'), ['unit-file']);
});

test('processes: a tool by its program or its script, and never a shell that names one', () => {
  const kind = (...argv) => classifyProcess(argv)?.kind;
  assert.equal(kind('node', '/r/node_modules/.bin/tsc', '-p', '.'), 'typecheck');
  assert.equal(kind('node', '--max-old-space-size=8192', '/r/node_modules/eslint/bin/eslint.js', '.'), 'lint');
  assert.equal(kind('node', '/r/node_modules/@playwright/test/cli.js', 'test'), 'e2e');
  assert.equal(kind('node', '/r/node_modules/electron-builder/cli.js', '--mac'), 'app');
  assert.equal(kind('/v/bin/python3', '-m', 'pytest', '-q'), 'unit');
  assert.equal(kind('/v/bin/python3', '/v/bin/pytest'), 'unit');
  assert.equal(kind('/x/cargo', 'test'), 'rust');
  assert.equal(kind('/bin/zsh', '-c', 'tsc -p .'), undefined);
  assert.equal(kind('claude'), undefined);
  assert.equal(kind('npm exec vitest run src/eslint', '', ''), undefined); // a title npm wrote over its arguments
  assert.equal(kind(), undefined);
});
