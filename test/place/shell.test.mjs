// place/shell.mjs: the simple commands in shell text, as words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseShell } from '../../place/shell.mjs';

const words = (text) => parseShell(text).commands.map((c) => c.words);

test('operators, quotes, escapes and line continuations', () => {
  assert.deepEqual(words(`cd "a b" && x 'c;d' \\\n  e\\ f | g; h & i`), [['cd', 'a b'], ['x', 'c;d', 'e f'], ['g'], ['h'], ['i']]);
  assert.deepEqual(words(`echo "say \\"tsc\\" now"`), [['echo', 'say "tsc" now']]);
});

test('redirections and their targets are not arguments', () => {
  assert.deepEqual(words('tsc -p . > /tmp/vitest.log 2>&1 < in &> all'), [['tsc', '-p', '.']]);
});

test('substitutions and subshells contribute their commands; control words do not count', () => {
  assert.deepEqual(words('a $(b c) `d`; (e; f)'), [['b', 'c'], ['d'], ['a', '$(b c)', '`d`'], ['e'], ['f']]);
  assert.deepEqual(words('if x; then y; fi; while ! z; do w; done'), [['x'], ['y'], ['z'], ['w']]);
  assert.deepEqual(words('echo $((1 + 2)) ${A:-(b)}'), [['echo', '$((1 + 2))', '${A:-(b)}']]);
});

test('a heredoc is the input of its command, not commands of its own', () => {
  const { commands } = parseShell("python3 - <<'E'\ntsc -p .\nE\nls");
  assert.deepEqual(commands, [{ words: ['python3', '-'], stdin: 'tsc -p .' }, { words: ['ls'] }]);
  assert.deepEqual(parseShell('cat > x.sh <<-E && b\n\ttsc\n\tE\nc').commands.map((c) => c.words), [['cat'], ['b'], ['c']]);
});

test('comments are kept apart, and a # inside a word is none', () => {
  assert.deepEqual(parseShell('# place:here why\na b#c # d').comments, ['place:here why', 'd']);
  assert.deepEqual(words('# x\na b#c # d'), [['a', 'b#c']]);
});

test('text it cannot follow ends quietly', () => {
  for (const text of ['a "b', "a 'b", 'a $(b', 'a <<E\nb', 'a `b', ')', 'a \\', '${']) assert.ok(Array.isArray(words(text)));
});
