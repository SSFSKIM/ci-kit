// What the machines are doing now: this Mac's memory, load and heavy jobs, and the mini's readiness.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { classifyProcess } from './classify.mjs';

const run = promisify(execFile);
const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// vm_stat's text -> { page, free_mb, …, decompressions, swapouts } (counts are pages since boot)
export function parseVmStat(text) {
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const pages = (name) => Number(new RegExp(`^"?${name}"?:\\s+(\\d+)`, 'm').exec(text)?.[1]);
  const mb = (name) => (pages(name) * page) / 1048576;
  const vm = {
    page,
    // What could be handed out without compressing anything: free pages, and half of the file cache, since the other
    // half is mostly the running programs' own code.
    available_mb: Math.round(mb('Pages free') + mb('Pages speculative') + mb('Pages purgeable') + mb('File-backed pages') / 2),
    decompressions: pages('Decompressions'),
    swapouts: pages('Swapouts'),
  };
  if (Object.values(vm).some(Number.isNaN)) throw new Error('vm_stat: unexpected output');
  return vm;
}

// Two readings { at, …parseVmStat } -> MB/s between them
export function rates(before, after) {
  const seconds = (after.at - before.at) / 1000;
  const rate = (key) => Math.max(0, ((after[key] - before[key]) * after.page) / 1048576 / seconds);
  return { decompress_mb_s: Math.round(rate('decompressions')), swapout_mb_s: Math.round(rate('swapouts')) };
}

// One reading, kept beside the two before it for the next decision's rates.
export async function noteMachine(store) {
  const reading = { ...parseVmStat((await run('vm_stat')).stdout), at: Date.now() };
  const earlier = store.readJson('machine.json', []);
  store.writeJson('machine.json', [...earlier, reading].slice(-3));
  return { reading, earlier };
}

// -> { available_mb, decompress_mb_s, swapout_mb_s, load, cores }. The rates need two readings: another decision's or
// the watcher's from the last 2 to 20 s serves as the first, else this waits a second between its own two.
export async function readMachine(store) {
  let { reading: after, earlier } = await noteMachine(store);
  let before = earlier.findLast((r) => r.at <= after.at - 2000 && r.at >= after.at - 20_000);
  if (!before) {
    before = after;
    await sleep(1000);
    ({ reading: after } = await noteMachine(store));
  }
  return { available_mb: after.available_mb, ...rates(before, after), load: loadavg()[0], cores: cpus().length };
}

// macOS's python3 at its real path when it is there: /usr/bin/python3 is a stub that costs more than the script does.
const CLT_PYTHON = '/Library/Developer/CommandLineTools/usr/bin/python3';

export async function readProcesses() {
  const { stdout } = await run(existsSync(CLT_PYTHON) ? CLT_PYTHON : '/usr/bin/python3', ['-I', '-S', here('./procs.py')], { maxBuffer: 64 * 1024 * 1024, timeout: 10_000 });
  return JSON.parse(stdout);
}

// The heavy jobs in a process table: each topmost heavy process with everything under it.
// -> [{ pid, start, kind, tool, cwd, mb, peak_mb, cpu, owners: [ancestor pids] }]
export function heavyJobs(procs, known = new Map()) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const children = new Map();
  for (const p of procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  const heavy = (p) => {
    const key = `${p.pid} ${p.start} ${p.argv.length} ${p.argv[0]}`; // the watcher asks again every few seconds
    if (!known.has(key)) known.set(key, classifyProcess(p.argv));
    return known.get(key);
  };
  const jobs = [];
  for (const p of procs) {
    const job = heavy(p);
    if (!job) continue;
    const owners = [];
    for (let up = byPid.get(p.ppid); up && !owners.includes(up.pid); up = byPid.get(up.ppid)) owners.push(up.pid);
    if (owners.some((pid) => heavy(byPid.get(pid)))) continue;
    let mb = 0;
    let peak = 0;
    let cpu = 0;
    const tree = [p];
    for (let i = 0; i < tree.length && i < procs.length; i++) {
      mb += tree[i].mb;
      peak = Math.max(peak, tree[i].peak_mb);
      cpu += tree[i].cpu;
      tree.push(...(children.get(tree[i].pid) ?? []));
    }
    // the tree's peak is at least what it holds now, and at least its largest process's own
    jobs.push({ pid: p.pid, start: p.start, ...job, cwd: p.cwd, mb, peak_mb: Math.max(mb, peak), cpu, owners });
  }
  return jobs;
}

const MINI_AGE = 60_000;
const MINI_SCRIPT = `
quiet_read
printf 'quiet=%s\\n' "$quiet_host"
printf 'jobs=%s\\n' "$(pgrep -x Runner.Worker | grep -c .)"
printf 'load=%s\\n' "$(sysctl -n vm.loadavg)"
printf 'cores=%s\\n' "$(sysctl -n hw.ncpu)"
`;

// The mini's answer -> { room, why }. Its reserved windows (mac/hooks/quiet.sh) hold whatever its load says.
export function miniRoom(text, limits) {
  const field = (name) => new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1];
  const load = Number(/[\d.]+/.exec(field('load') ?? '')?.[0]);
  const cores = Number(field('cores'));
  if (field('quiet') === undefined || !(cores > 0) || Number.isNaN(load)) return { room: false, why: 'gave no readable state' };
  if (field('quiet') !== '') return { room: false, why: 'is reserved now' };
  if (Number(field('jobs')) > 0) return { room: false, why: 'is running a job' };
  if (load > (limits.load_per_core * cores) / 2) return { room: false, why: `is at load ${Math.round(load)}` };
  return { room: true, why: 'has room' };
}

// One ssh of at most 3 s a minute for the whole machine, a failure remembered like an answer. The mini needs nothing
// installed: the quiet-window reader goes over with the question.
export async function readMini(host, store, limits) {
  const cached = store.readJson('mini.json', null);
  if (cached?.host === host && Date.now() - cached.at < MINI_AGE) return cached.state;
  const state = await new Promise((done) => {
    const child = execFile('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', host, 'bash -s'], { timeout: 3000 }, (err, stdout) =>
      done(err ? { room: false, why: 'did not answer in 3 s' } : miniRoom(stdout, limits)));
    child.stdin.on('error', () => {});
    child.stdin.end(readFileSync(here('../mac/hooks/quiet.sh'), 'utf8') + MINI_SCRIPT);
  });
  store.writeJson('mini.json', { host, at: Date.now(), state });
  return state;
}
