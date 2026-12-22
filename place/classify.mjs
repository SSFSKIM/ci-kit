// What heavy jobs a shell command would start on this machine. A guess from its text, for routing and never for
// permission: what it cannot read is no job, so the command runs.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parseShell } from './shell.mjs';

const DATA = JSON.parse(readFileSync(new URL('./tools.json', import.meta.url), 'utf8'));
const { tools: TOOLS, max_files: MAX_FILES } = DATA;
const REMOTE = new Set(DATA.remote);
const DEPTH = 4; // scripts calling scripts, sh -c inside sh -c

// Programs that run the command after them: the options of theirs that take a value, and how many plain words come first.
const WRAPPERS = {
  nice: { values: ['-n'] }, nohup: {}, time: {}, exec: { values: ['-a'] }, command: { stop: ['-v', '-V'] }, builtin: {}, noglob: {},
  env: { values: ['-u', '-C', '-S'] }, timeout: { values: ['-k', '-s', '--signal', '--kill-after'], words: 1 },
  gtimeout: { values: ['-k', '-s', '--signal', '--kill-after'], words: 1 }, caffeinate: { values: ['-t', '-w'] },
  taskpolicy: { values: ['-c', '-t', '-l', '-d', '-g'] }, stdbuf: { values: ['-i', '-o', '-e'] }, sudo: { values: ['-u', '-g'] },
  arch: { values: ['-e'] }, xargs: { values: ['-n', '-P', '-I', '-L', '-d', '-s', '-E'] }, xcrun: { values: ['--sdk', '-sdk', '--toolchain'] },
  lockf: { values: ['-t'], words: 1 }, flock: { values: ['-w', '-E'], words: 1 }, npx: { values: ['-p', '--package'] },
  pnpx: {}, bunx: {}, uvx: { values: ['--from', '--with', '-p', '--python'] }, 'nice-run': {},
};
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash']);
const MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const MANAGER_VALUES = new Set(['--filter', '-F', '--prefix', '--workspace', '-w', '--cwd', '--loglevel', '--reporter']);
const MANAGER_DIRS = new Set(['-C', '--dir', '--prefix', '--cwd']);
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;

const skipOptions = (words, from, values = []) => {
  let i = from;
  while (i < words.length && /^[-+]./.test(words[i]) && words[i] !== '--') i += values.includes(words[i]) ? 2 : 1;
  return words[i] === '--' ? i + 1 : i;
};

const expandPath = (path, env) =>
  path.replace(/^~(?=\/|$)/, homedir()).replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, a, b) => env[a ?? b] ?? all);

function toolJob(name, args) {
  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
  if (!tool) return null;
  if (tool.light?.some((word) => args.includes(word))) return null;
  if (tool.light_pairs?.some(([a, b]) => args.some((word, i) => word === a && args[i + 1] === b))) return null;
  if (tool.light_inputs) { // still images in, so one image out
    const inputs = args.filter((_, i) => args[i - 1] === '-i');
    if (inputs.length > 0 && inputs.every((path) => new RegExp(tool.light_inputs).test(path))) return null;
  }
  if (tool.only) {
    const first = args[skipOptions(args, args[0]?.startsWith('+') ? 1 : 0)]; // cargo +nightly test
    if (!tool.only.includes(first)) return null;
  }
  if (tool.needs && !tool.needs.some((word) => args.includes(word))) return null;
  let kind = tool.kind;
  if (tool.file_kind) {
    const files = [];
    for (let i = 0; i < args.length; i++) {
      if (tool.options?.includes(args[i])) i++;
      else if (!args[i].startsWith('-') && !['run', 'related', 'watch'].includes(args[i]) && !/^\d+$/.test(args[i])) files.push(args[i]);
    }
    // a file, a test inside it (a.py::test) or a vitest name filter; not a directory, a glob or a variable
    if (files.length > 0 && files.length <= MAX_FILES && files.every((f) => /\.\w+(?:::.*|:\d+)?$/.test(f) && !f.includes('*'))) kind = tool.file_kind;
  }
  return { kind, tool: name };
}

// The words of one simple command -> its jobs. ctx: { cwd, env, depth, offers } and what it learns along the way.
function wordsJobs(words, ctx, stdin) {
  let i = 0;
  while (i < words.length && ASSIGNMENT.test(words[i])) i++;
  words = words.slice(i);
  if (words.length === 0 || ctx.depth > DEPTH) return [];
  const path = words[0];
  const name = basename(path);
  const args = words.slice(1);
  const deeper = (extra) => ({ ...ctx, depth: ctx.depth + 1, ...extra });

  const alias = ctx.aliases?.[path.replace(/^\.\//, '')];
  if (alias) return toolJob(alias, args) ? [{ ...toolJob(alias, args), cwd: ctx.cwd }] : [];
  if (REMOTE.has(name) || ctx.remote?.includes(path.replace(/^\.\//, ''))) return [];

  if (Object.hasOwn(WRAPPERS, name)) {
    const { values, words: plain = 0, stop } = WRAPPERS[name];
    if (stop?.includes(args[0])) return [];
    let at = skipOptions(args, 0, values);
    while (name === 'env' && ASSIGNMENT.test(args[at] ?? '')) at++;
    return wordsJobs(args.slice(at + plain), deeper());
  }
  if (SHELLS.has(name) || name === 'eval') {
    if (name === 'eval') return textJobs(args.join(' '), deeper());
    const c = args.findIndex((word) => /^-[a-z]*c$/.test(word));
    if (c >= 0) return textJobs(args[c + 1] ?? '', deeper());
    if (args.some((word) => /^-[a-z]*n$/.test(word))) return []; // a syntax check
    const at = skipOptions(args, 0, ['-o']);
    if (args[at] === undefined) return stdin === undefined ? [] : textJobs(stdin, deeper());
    return scriptJobs(args.slice(at), ctx);
  }
  if (MANAGERS.has(name)) return managerJobs(name, args, ctx);
  if (name === 'uv' || name === 'poetry' || name === 'pdm' || name === 'rye') {
    return args[0] === 'run' ? wordsJobs(args.slice(1 + skipOptions(args.slice(1), 0, ['--with', '--python', '-p', '--extra', '--group', '--project', '--directory', '--with-requirements'])), deeper()) : [];
  }
  if (/^(?:python|pypy)[\d.]*$/.test(name) || (path.startsWith('$') && args[0] === '-m')) {
    const m = args.indexOf('-m');
    if (m >= 0 && args.slice(0, m).every((word) => word.startsWith('-'))) return found(toolJob(args[m + 1], args.slice(m + 2)), ctx);
    if (args.includes('-c')) return [];
    return wrappedJobs(args.slice(skipOptions(args, 0, ['-X', '-W']) + 1), ctx);
  }
  if (name === 'node' || name === 'tsx') {
    if (args.includes('--test')) {
      const files = args.filter((word) => !word.startsWith('-'));
      return found({ kind: files.length > 0 && files.length <= MAX_FILES && files.every((f) => !f.includes('*')) ? 'unit-file' : 'unit', tool: 'node --test' }, ctx);
    }
    if (args.includes('-e') || args.includes('--eval') || args.includes('-p')) return [];
    const at = skipOptions(args, 0, ['-r', '--require', '--import', '--loader']);
    if (args[at] === undefined) return [];
    const script = basename(args[at]).replace(/\.[cm]?js$/, '');
    const job = toolJob(script, args.slice(at + 1));
    return job ? found(job, ctx) : wrappedJobs(args.slice(at + 1), ctx);
  }
  if (Object.hasOwn(TOOLS, name)) return found(toolJob(name, args), ctx);
  if (/\.(?:sh|bash|zsh)$/.test(name)) return scriptJobs(words, ctx);
  // a program or function of the repo's or the agent's own (./with-lock, $RUN): it may run the command it is given
  if (path.includes('/') && !/^\/(?:usr|bin|sbin|opt)\//.test(path)) {
    // one named after the tool it wraps (Scripts/swift-low build)
    const wrapped = name.split('-')[0];
    if (name !== wrapped && TOOLS[wrapped]?.only?.includes(args[0])) return found(toolJob(wrapped, args), ctx);
    return wrappedJobs(args, ctx);
  }
  if (path.startsWith('$')) return wrappedJobs(args, ctx);
  return [];
}

const found = (job, ctx) => (job ? [{ ...job, cwd: ctx.cwd }] : []);

// The arguments of a program we do not know: a heavy tool named as a word of its own starts the command it was given.
// A command given as one quoted string is left alone, since that is the shape of a remote runner's.
function wrappedJobs(args, ctx) {
  for (let i = 0; i < args.length; i++) {
    const name = basename(args[i]);
    if (/\s/.test(args[i])) return [];
    if (Object.hasOwn(TOOLS, name) || ['npx', 'pnpm', 'npm', 'nice', 'timeout', 'uv', 'node'].includes(name)) return wordsJobs(args.slice(i), { ...ctx, depth: ctx.depth + 1 });
  }
  return [];
}

// A shell script: the command it is given as arguments, else what its text runs, when it can be read.
function scriptJobs([path, ...args], ctx) {
  const given = wrappedJobs(args, ctx);
  if (given.length > 0 || !ctx.readText) return given;
  const file = expandPath(path, ctx.env);
  const at = isAbsolute(file) ? file : resolve(ctx.cwd, file);
  const text = ctx.written?.get(at) ?? (file.includes('$') ? null : ctx.readText(at));
  return text ? textJobs(text, { ...ctx, depth: ctx.depth + 1 }) : [];
}

function managerJobs(name, args, ctx) {
  let cwd = ctx.cwd;
  let i = 0;
  let selected = false; // --filter, -r: the script belongs to another package
  while (i < args.length && args[i].startsWith('-')) {
    if (MANAGER_DIRS.has(args[i])) cwd = resolve(cwd, expandPath(args[i + 1] ?? '.', ctx.env));
    if (/^(?:--filter|-F|-r|--recursive|--workspaces?|-w)\b/.test(args[i])) selected = true;
    i += MANAGER_VALUES.has(args[i]) || MANAGER_DIRS.has(args[i]) ? 2 : 1;
  }
  const verb = args[i];
  const rest = args.slice(i + 1);
  const inner = { ...ctx, cwd, depth: ctx.depth + 1 };
  if (verb === undefined) return [];
  if (['exec', 'x', 'dlx'].includes(verb)) return wordsJobs(rest.slice(skipOptions(rest, 0, ['-p', '--package'])), inner);
  if (name === 'bun' && verb === 'test') return found({ kind: rest.some((word) => /\.\w+$/.test(word)) ? 'unit-file' : 'unit', tool: 'bun test' }, inner);
  let script = verb;
  let extra = rest;
  if (verb === 'run' || verb === 'run-script') {
    const at = skipOptions(rest, 0);
    script = rest[at];
    extra = rest.slice(at + 1);
  } else if (name === 'npm' && !['test', 't', 'tst'].includes(verb)) return [];
  if (script === 't' || script === 'tst') script = 'test';
  if (script === undefined) return [];
  if (extra[0] === '--') extra = extra.slice(1);
  const body = selected ? null : packageScript(cwd, script, ctx);
  if (body) return textJobs([body, ...extra.map((word) => (/^[\w./:=@,+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`))].join(' '), inner);
  // the package cannot be read (another package's script, a directory made by this very command): the tool's own name
  // pnpm and yarn also run a binary by its bare name
  return Object.hasOwn(TOOLS, script) && name !== 'npm' ? found(toolJob(script, extra), inner) : [];
}

function packageScript(cwd, script, ctx) {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const text = ctx.readText?.(join(dir, 'package.json'));
    if (text) {
      try {
        const body = JSON.parse(text).scripts?.[script];
        return typeof body === 'string' ? body : null;
      } catch {
        return null;
      }
    }
    if (dirname(dir) === dir) return null;
  }
}

function textJobs(text, ctx) {
  const jobs = [];
  let { cwd } = ctx;
  const written = new Map(ctx.written); // scripts this very command writes: `cat > x.sh <<E … E; bash x.sh`
  ctx = { ...ctx, written };
  for (const { words, stdin, out } of parseShell(text).commands) {
    if (out && stdin !== undefined) written.set(resolve(cwd, expandPath(out, ctx.env)), stdin);
    if (words[0] === 'cd' && words[1] !== undefined && words[1] !== '-') {
      const to = expandPath(words[1], ctx.env);
      if (!to.includes('$')) cwd = resolve(cwd, to);
      continue;
    }
    jobs.push(...wordsJobs(words, { ...ctx, cwd }, stdin));
  }
  return jobs;
}

const readSmall = (path) => {
  try {
    const text = readFileSync(path, 'utf8');
    return text.length <= 256 * 1024 ? text : null;
  } catch {
    return null;
  }
};

// -> [{ kind, tool, cwd }], in the order the command names them. aliases ({ program: tool }) and remote ([program]) are
// the repo's own words (place/repo.mjs).
export function classify(command, { cwd = process.cwd(), env = process.env, readText = readSmall, aliases, remote } = {}) {
  return textJobs(command, { cwd, env, readText, aliases, remote, depth: 0 });
}

// `# place:here <why>` in the command: the agent keeps the job on this machine. A comment changes nothing the command
// does, nor what a permission rule sees it run. -> the reason, '' when none is given, or null
export function overrideOf(command) {
  if (!command.includes('place:here')) return null;
  for (const comment of parseShell(command).comments) {
    const m = /^place:here\b\s*(.*)$/.exec(comment);
    if (m) return m[1].trim();
  }
  return null;
}

// One process of the process table (its argv) -> the heavy tool it is, or null. No shells: their children show up themselves.
export function classifyProcess(argv) {
  if (argv.length === 0 || SHELLS.has(basename(argv[0]).replace(/^-/, ''))) return null;
  const name = basename(argv[0]);
  let at = 0;
  if (name === 'node' || /^python[\d.]*$/i.test(name)) {
    if (argv[1] === '-m') at = 2;
    else at = skipOptions(argv, 1, ['-r', '--require', '--import', '--loader', '-X', '-W']);
    if (name === 'node' && argv.includes('--test')) return { kind: 'unit', tool: 'node --test' };
  }
  if (argv[at] === undefined) return null;
  let tool = basename(argv[at]).replace(/\.[cm]?js$/, '');
  // a package's cli.js is named after the package
  if (tool === 'cli') tool = /\/node_modules\/@?([^/]+)\/(?:.*\/)?cli\.[cm]?js$/.exec(argv[at].slice(argv[at].lastIndexOf('/node_modules/')))?.[1] ?? tool;
  return toolJob(TOOL_FILES[tool] ?? tool, argv.slice(at + 1));
}
// a tool whose file is not named after it
const TOOL_FILES = { 'swift-build': 'swiftc', 'swift-test': 'swiftc', 'py.test': 'pytest', 'cargo-clippy': 'rustc' };
