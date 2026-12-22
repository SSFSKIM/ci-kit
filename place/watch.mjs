// Watches this Mac's heavy jobs until there are none, and records what each took: its peak footprint, duration and CPU,
// by repo and kind. It reads the process table and touches nothing. One runs per machine, started by the first heavy
// command that finds none.
import { heavyJobs, noteMachine, readProcesses } from './machine.mjs';
import { findRepo } from './repo.mjs';

const EVERY = 5000;
const IDLE = 60_000; // how long to stay with nothing running: the job that started it may still be on its way

export const watching = (store) => {
  const release = store.lock('watch.lock');
  release?.();
  return !release;
};

// The jobs of one look folded into those already followed. -> the jobs that ended since the last look
export function follow(jobs, now, seen) {
  for (const job of jobs) {
    const key = `${job.pid} ${job.start}`;
    const known = seen.get(key) ?? { ...job, peak_mb: 0, cpu: 0 };
    seen.set(key, { ...known, peak_mb: Math.max(known.peak_mb, job.peak_mb), cpu: Math.max(known.cpu, job.cpu), last: now });
  }
  const ended = [...seen].filter(([, job]) => job.last < now);
  for (const [key] of ended) seen.delete(key);
  return ended.map(([, job]) => job);
}

export async function watch(store, { every = EVERY, idle = IDLE, read = readProcesses, note = noteMachine, now = Date.now } = {}) {
  let release = store.lock('watch.lock');
  for (let i = 0; !release && i < 5; i++) { // a moment's hold is only somebody asking whether there is a watcher
    await new Promise((done) => setTimeout(done, 30));
    release = store.lock('watch.lock');
  }
  if (!release) return false;
  const seen = new Map();
  let known = new Map();
  try {
    for (let busy = now(); now() - busy < idle;) {
      const at = now();
      const fresh = new Map();
      await note(store); // a decision that finds a fresh reading does not wait to take its own
      const procs = await read();
      // keep only the answers about processes still there
      for (const p of procs) {
        const key = `${p.pid} ${p.start} ${p.argv.length} ${p.argv[0]}`;
        if (known.has(key)) fresh.set(key, known.get(key));
      }
      known = fresh;
      const jobs = heavyJobs(procs, known);
      if (jobs.length > 0) busy = at;
      for (const job of follow(jobs, at, seen)) {
        store.append('observed.jsonl', {
          repo: findRepo(job.cwd || '/')?.name ?? null, kind: job.kind, tool: job.tool, peak_mb: job.peak_mb,
          seconds: Math.round(job.last / 1000 - job.start), cpu_s: Math.round(job.cpu), at,
        });
      }
      await new Promise((done) => setTimeout(done, every));
    }
  } finally {
    release();
  }
  return true;
}
