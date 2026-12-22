// One command weighed: the jobs in it, what each is expected to take, the machine's state, and a decision for each.
import { classify, keptHere } from './classify.mjs';
import { decide } from './decide.mjs';
import { estimateFor, LIMITS } from './estimate.mjs';
import { heavyJobs, readMachine, readMini, readProcesses } from './machine.mjs';
import { findRepo, offersFor, repoTools, repoWords } from './repo.mjs';

const ADMITTED_MS = 90_000; // an admitted job not seen running by then is no longer waited for
const READ = { machine: readMachine, processes: readProcesses, mini: readMini };

const once = (fn) => {
  const answers = new Map();
  return (key) => {
    if (!answers.has(key)) answers.set(key, fn(key));
    return answers.get(key);
  };
};

// When the hook was called: the start of the earliest process between this one and the session. The command cannot have
// started before it.
function calledAt(procs, asker, owner) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  let start = Date.now() / 1000;
  for (let p = byPid.get(asker), hops = 0; p && p.pid !== owner && hops < 20; p = byPid.get(p.ppid), hops++) start = Math.min(start, p.start);
  return start;
}

// The first running job that a call of `owner`'s, made at `began`, can have started. The kind is compared without its
// size: `vitest run "$f"` is read as a suite and seen as a file.
const whole = (kind) => kind.replace(/-file$/, '');
const startedBy = ({ owner, began, kinds }, running) => running.filter((job) => job.owners.includes(owner) && job.start >= began && kinds.includes(whole(job.kind)))
  .toSorted((a, b) => a.start - b.start)[0];

// Decides about one command. -> { heavy: [{ repo, kind, tool, enforced, estimate, decision }], machine, running, kept,
// refused }, or null when it starts no heavy job.
//   owner: the session's pid; asker: the pid of the process asking for it
//   started: the command is not waiting for the answer, so its job may be running already
//   enforces: whether a repo's jobs may be refused; host: the mini's
//   admit: count what is let through against the next decision
export async function consider(command, { cwd, owner = null, asker = process.pid, started = false, enforces = () => false, store, host = null, admit = false, read = READ }) {
  const repoAt = once(findRepo);
  const toolsOf = once(repoTools);
  const wordsOf = once(repoWords);
  const jobs = new Map(); // the same kind twice in one repo is one question
  for (const { kind, tool, cwd: at } of classify(command, { cwd, toolsAt: (dir) => toolsOf(repoAt(dir)?.top) })) {
    const repo = repoAt(at);
    const key = `${repo?.top} ${kind}`;
    if (!jobs.has(key)) jobs.set(key, { repo: repo?.name ?? null, kind, tool, words: wordsOf(repo?.top) });
  }
  if (jobs.size === 0) return null;
  const kept = keptHere(command);

  // One decision at a time on this machine, its readings included: they are what costs, and each counts the last one.
  return store.locked(async () => {
    const observed = store.readLog('observed.jsonl');
    const heavy = [...jobs.values()].map(({ words, ...job }) => ({
      ...job, enforced: enforces(job.repo), offers: offersFor(words, job.kind), estimate: estimateFor(job.kind, job.repo, { observed, own: words.estimates }),
    }));
    let [machine, procs] = await Promise.all([read.machine(store), read.processes()]);
    let running = heavyJobs(procs).map((job) => ({
      ...job, peak_mb: Math.max(job.mb, estimateFor(job.kind, repoAt(job.cwd || '/')?.name ?? null, { observed }).peak_mb),
    }));

    // Every job is charged once. This command's own, when it started before it could be weighed, is not charged against
    // itself: what it holds is given back. It is told apart first, so that no older call's admission can claim it. An
    // admitted job that is running is charged as running, and one not seen by ADMITTED_MS no longer counts.
    const call = { owner, began: calledAt(procs, asker, owner), kinds: [...new Set(heavy.map((job) => whole(job.kind)))] };
    const own = started ? startedBy(call, running) : undefined;
    if (own) {
      running = running.filter((job) => job !== own);
      machine = { ...machine, available_mb: machine.available_mb + own.mb };
    }
    const before = store.readJson('admitted.json', []);
    const covered = new Set();
    const admitted = before.filter((earlier) => {
      if (Date.now() - earlier.at >= ADMITTED_MS) return false;
      const job = startedBy(earlier, running.filter((r) => !covered.has(r)));
      if (job) covered.add(job);
      return !job;
    });

    const settle = (mini) => {
      for (const job of heavy) job.decision = decide({ estimate: job.estimate, machine, running, admitted, offers: job.offers, mini, kept, limits: LIMITS });
    };
    settle(null);
    // the mini is asked only when the answer matters
    if (host && heavy.some(({ decision }) => decision.mini)) settle(await read.mini(host, store, LIMITS));

    const refused = heavy.some((job) => job.enforced && job.decision.place !== 'here');
    if (admit) {
      // one after another, as && and ; run them: the largest stands for the command
      if (!refused && !own) admitted.push({ ...call, at: Date.now(), peak_mb: Math.max(...heavy.map((job) => job.estimate.peak_mb)) });
      if (admitted.length > 0 || before.length > 0) store.writeJson('admitted.json', admitted);
    }
    return { heavy: heavy.map(({ offers, ...job }) => job), machine, running, kept, refused };
  });
}
