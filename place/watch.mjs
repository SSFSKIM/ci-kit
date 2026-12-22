// Watches this Mac's heavy jobs until there are none, and records what each took: its peak footprint, duration and CPU,
// by repo and kind. It reads the process table and touches nothing. One runs per machine, started by the first heavy
// command that finds none.
import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { heavyJobs, noteMachine, readProcesses } from './machine.mjs';
import { findRepo } from './repo.mjs';

const EVERY = 5000;
const IDLE = 60_000; // how long to stay with nothing running: the job that started it may still be on its way

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

// One pid file per machine, taken over when its holder is gone. -> release(), or null when another watcher is alive
function claim(path) {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(path, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const holder = Number(readFileSync(path, 'utf8'));
      if (holder > 0 && alive(holder)) return null;
      rmSync(path, { force: true });
    }
  }
  return null;
}

export const watching = (store) => {
  try {
    const holder = Number(readFileSync(join(store.dir, 'watch.pid'), 'utf8'));
    return holder > 0 && alive(holder);
  } catch {
    return false;
  }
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
  const release = claim(join(store.dir, 'watch.pid'));
  if (!release) return false;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => (release(), process.exit(0)));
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
