// One command weighed: the jobs in it, what each is expected to take, the machine's state, and a decision for each.
import { classify, overrideOf } from './classify.mjs';
import { decide } from './decide.mjs';
import { estimateFor, LIMITS } from './estimate.mjs';
import { heavyJobs, readMachine, readMini, readProcesses } from './machine.mjs';
import { findRepo, offersFor, repoTools, repoWords } from './repo.mjs';

const ADMITTED_MS = 90_000; // an admitted job not seen running by then is no longer waited for
const READ = { machine: readMachine, processes: readProcesses, mini: readMini };

// Decides about one command. -> { repo, heavy: [{ kind, tool, repo, estimate, decision }], machine, running, override },
// or null when it starts no heavy job.
//   owner: the pid of the session asking; host: the mini's; admit: count what is let through against the next decision
export async function consider(command, { cwd, owner = null, store, host = null, admit = false, read = READ }) {
  const base = findRepo(cwd);
  const kinds = new Map(); // the same kind twice is one question
  for (const job of classify(command, { cwd, ...repoTools(base?.top) })) {
    if (!kinds.has(job.kind)) kinds.set(job.kind, job);
  }
  if (kinds.size === 0) return null;
  const at = [...kinds.values()][0].cwd; // where the command goes first: `cd ../other && tsc`
  const repo = findRepo(at) ?? base;
  const words = repoWords(repo?.top);

  const observed = store.readLog('observed.jsonl');
  const name = repo?.name ?? null;
  const [machine, procs] = await Promise.all([read.machine(store), read.processes()]);
  const running = heavyJobs(procs).map((job) => ({
    ...job, peak_mb: Math.max(job.mb, estimateFor(job.kind, findRepo(job.cwd || '/')?.name ?? null, { observed }).peak_mb),
  }));
  const override = overrideOf(command);
  const heavy = [...kinds.values()].map(({ kind, tool }) => ({ kind, tool, repo: name, estimate: estimateFor(kind, name, { observed, own: words.estimates }) }));

  const settle = (admitted, mini) => {
    for (const job of heavy) {
      job.decision = decide({ estimate: job.estimate, machine, running, admitted, offers: offersFor(words, job.kind), mini, override, limits: LIMITS });
    }
  };
  const pending = (now) => store.readJson('admitted.json', []).filter((job) => now - job.at < ADMITTED_MS
    && !running.some((r) => r.start >= job.at / 1000 - 2 && r.owners.includes(job.owner)));

  // The mini is asked before the lock is taken, and only when the answer matters.
  settle(pending(Date.now()), null);
  const wantsMini = heavy.some((job) => job.decision.place !== 'here' && !offersFor(words, job.kind).linux && offersFor(words, job.kind).mini);
  const mini = wantsMini && host ? await read.mini(host, store, LIMITS) : null;
  await store.locked(() => {
    const now = Date.now();
    const admitted = pending(now);
    settle(admitted, mini);
    if (!admit || heavy.some((job) => job.decision.place !== 'here')) return;
    // one after another, as && and ; run them: the largest stands for the command
    admitted.push({ owner, at: now, peak_mb: Math.max(...heavy.map((job) => job.estimate.peak_mb)) });
    store.writeJson('admitted.json', admitted);
  });
  return { repo: name, heavy, machine, running, override };
}
