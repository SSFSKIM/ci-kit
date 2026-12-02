// The GCE launcher's reconciliation (spec §3a The launcher): one tick, with every outside effect injected so the
// orchestration is testable. server.mjs runs ticks for Cloud Scheduler and the webhook (ticker.mjs). The decisions
// are in logic.mjs; this file observes (Compute Engine, GitHub, the ledger), decides through logic.mjs, and acts.
// Durable state lives in provider instances, the ledger and GitHub; refusal/outage memory is process-local.
// Two overlapping ticks (Cloud Run can briefly run two) converge: deletes and unregisters treat 404
// as done, ledger rows are keyed by allocation and only move forward, and an over-launch leaves idle runners that the
// idle rule removes. Quota is the hard cap: a refusal is remembered for the rest of the tick, scoped to what ran out
// (logic.mjs quotaScope), and later launches skip what it covers; one with nothing left to try waits in GitHub's queue.
// A tick reads everything it can at once and launches before it cleans up (spec M3): a job's wait for its VM is
// mostly the time to its first insert. A run that has begun before its pool jobs are queued gets their VMs launched
// ahead of them (spec M5, prelaunch.mjs), after the queued jobs' launches and with what they leave of max_vcpus.
// An insert still unsettled RACE_AFTER_MS after it was sent is raced by a second allocation of its size in another zone
// (spec M6), while the first keeps waiting on its own operation and is never moved; whichever VM's runner a job takes
// first serves it, and the other is an ordinary unclaimed VM the idle rule removes.
// A job lost to a preemption is rerun once its run has completed (settleReruns), from the rerun its row owes.
import { providerKey, providerRunnerName } from './providers/contracts.mjs';
import { keyOf, providerWalk, createAdmission, schedulingView } from './scheduling.mjs';
import { createProvider, gceWalkResult } from './providers/gce.mjs';
import { createAlerts } from '../../pool/lib/alerts.mjs';
import { queuedPoolJobs } from '../../pool/agent/logic.mjs';
import {
  allocationId, repoLabel, planLaunches, runnersNeverOnline, quotaBlocks, insertOutcome, walkPlacements, stockoutMemory,
  jitRequest, reviewInstances, reviewRows, orphanRunners, reportable, claimedInstances,
  raceAttempts, walkRecord, unsettledInsert, quotaMetric, lostRunner, shutdownSignalled, RACE_AFTER_MS,
} from './logic.mjs';
import { planPrelaunches } from './prelaunch.mjs';
import { createPreparation } from './preparation.mjs';
import { launchRow, runningRow, withJob, jobRecord, finalRow, dailyLine, launchCounts } from './ledger.mjs';
import { isRateLimited } from '../../lib/github.mjs';

export const TICK_BUDGET_MS = 45_000;
const INSERT_DEADLINE_MS = 40_000;
const PARALLEL_LAUNCHES = 16; // a burst launches in one round: each insert waits ~10–20 s for its operation
const DAILY_WITHIN_MS = 2 * 3600_000; // the 26 h ledger window holds all of yesterday only early in the day
// Cloud NAT's samples take up to 225 s to be readable: the day's line, which reads its NAT once, waits past that.
const DAILY_AFTER_MS = 5 * 60_000;
// How long a launch waits for the placements' limits (room.mjs) when the cache must read them: the read runs beside the
// tick's other reads and is done long before, so this only bounds a slow one, after which the walk runs without them.
const LIMITS_WAIT_MS = 3_000;
// The reruns rows owe (settleReruns): each run owed one is read at most every RERUN_EVERY_MS (GitHub fails a lost job
// at once or about 10 min after its runner went, and the run completes after that, so a few minutes' lag costs little
// against the REST budget every tool shares), and at most RERUN_RUNS_PER_TICK runs a tick, so a burst of losses
// cannot hold the tick. A run at RERUN_ATTEMPT_CAP is rerun no more: repeated preemptions do not chain reruns.
const RERUN_EVERY_MS = 5 * 60_000;
const RERUN_RUNS_PER_TICK = 5;
const RERUN_ATTEMPT_CAP = 3;
// The sweep's share of a tick: no GitHub or ledger call starts past it, so one big run's many job reads cannot hold the
// tick; what it leaves stays owed, its run read first next tick. The writes that record a rerun just sent still run.
const RERUN_BUDGET_MS = 30_000;
const CUT = Symbol('rerun budget spent');
// The events a public repo's runs are served for (docs/pool.md).
const PUBLIC_EVENTS = ['push', 'workflow_dispatch', 'schedule'];
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const iso = (ms) => new Date(ms).toISOString();
const NEVER = new Promise(() => {});

// deps: {provider, gh, ledger, cfg, config, now, log, error, random, alert, after, stockouts, rerunChecks, consoles}. A caller may
// supply gce/limits instead of provider to construct the same GCE adapter. error(message, fields) logs at ERROR
// what a log-based alert watches (gce/deploy.sh alert), log otherwise.
// cfg: the gce.json it runs, config: that file's commit.
// after(ms) → {promise, cancel}: a timer, the race's (tests run it on their clock).
export class Launcher {
  constructor(deps) {
    Object.assign(this, deps);
    this.now ??= Date.now;
    this.log ??= () => {};
    this.error ??= (message) => this.log(message);
    this.alert ??= createAlerts(this.gh, this.cfg.ledger.repo, { log: this.log });
    this.budgetMs ??= TICK_BUDGET_MS;
    this.insertDeadlineMs ??= INSERT_DEADLINE_MS;
    this.stockouts ??= stockoutMemory(); // the server passes one kept across ticks (logic.mjs stockoutMemory)
    this.rerunChecks ??= new Map(); // `repo#run` → when it was last read for its owed rerun; the server keeps one across ticks
    this.consoles ??= new Set(); // the never-online VMs whose console was logged (logConsoles); the server keeps one across ticks
    this.after ??= (ms) => {
      let timer;
      const promise = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
      return { promise, cancel: () => clearTimeout(timer) };
    };
    this.providerState ??= new Map();
    this.creditPreference ??= (account) => !account.credit; // a credit account needs durable billing authority
    this.provider ??= createProvider({ gce: this.gce, cfg: this.cfg, config: this.config, now: this.now, log: this.log,
      after: this.after, limits: this.limits, insertDeadlineMs: this.insertDeadlineMs });
    this.providers = new Map((deps.providers ?? [this.provider]).filter((p) => p.name !== 'ec2' || this.ec2?.accounts.some((a) => a.account === p.account)).map((p) => [keyOf(p, this.cfg.project), p]));
  }

  providerOf(value) { return this.providers.get(keyOf(value, this.cfg.project)); }
  known(seen, value) { return seen.inventories.get(keyOf(value, this.cfg.project))?.complete === true; }
  partitions(seen) {
    return [...seen.inventories].filter(([key, inventory]) => inventory.complete || JSON.parse(key)[0] === 'gce').map(([key, inventory]) => ({
      ...seen, ...inventory, rows: seen.rows.filter((r) => keyOf(r, this.cfg.project) === key),
      instances: seen.instances.filter((i) => keyOf(i, this.cfg.project) === key), api: this.providers.get(key),
    })).filter((part) => part.api);
  }

  // One reconciliation. Throws only when Compute Engine or the ledger cannot be read (the tick then did nothing), or
  // when the image list cannot be read for a launch. out.firstInsert: when the tick sent its first insert, or null;
  // out.prelaunched: the VMs of out.launched launched ahead of a run's pool jobs; out.raced: those that race another's
  // slow insert (`<race> for <original>`). The walks' counts (spec M6): out.inserts, every insert sent, {zone, machine,
  // provisioning, outcome, seconds from send to settle, null when it never settled}; and of the rows the launches wrote,
  // out.refusals, out.slow and out.onDemand (ledger.mjs launchCounts). out.full: the attempts skipped for want of room,
  // by the limit each would pass (room.mjs); out.cut: the launches the tick's deadline cut off, which the server runs a
  // follow-up tick for (ticker.mjs). out.preparation: call spans (preparation.mjs), including the server's setup and
  // config reads when it passes the tick's recorder.
  async tick(preparation = createPreparation({ now: this.now })) {
    const deadline = this.now() + this.budgetMs;
    const out = {
      launched: [], prelaunched: [], raced: [], deleted: [], unregistered: [], finalized: [], waiting: 0, firstInsert: null, inserts: [], full: {}, cut: 0,
      preparation: preparation.calls,
    };
    const seen = await preparation.time('observe', () => this.observe(preparation));
    // Launches start first, and the cleanup runs beside them: neither waits for the other. Launching before cleaning
    // up can only under-admit for a tick (a VM about to be deleted still counts against max_vcpus), never over-admit.
    // The never-online report starts after both, and its console reads run only while they do: a read never holds the
    // tick, nor the next one, which the ticker starts only once this one has ended.
    seen.cleaning = this.cleanUp(seen, out);
    const work = Promise.allSettled([this.launchAll(seen, out, deadline, preparation), seen.cleaning]);
    const reported = this.reportNeverOnline(seen, work);
    const done = await work;
    await reported;
    const failed = done.find((d) => d.status === 'rejected');
    if (failed) throw failed.reason;
    await this.daily(seen);
    await this.settleReruns(seen);
    return Object.assign(out, launchCounts(seen.launches));
  }

  async cleanUp(seen, out) {
    await this.recordJobs(seen);
    // Learning how unsettled inserts ended runs beside the retirements, so a slow or failing operation read never holds
    // a VM's deletion; only finalizing rows, which may rewrite the same rows, waits for it (within its budget).
    const settling = this.settleInserts(seen);
    settling.catch(() => {});
    await this.cleanInstances(seen, out);
    await settling;
    await this.settleRows(seen, out);
    await this.cleanRunners(seen, out);
    await this.cleanLeftovers(seen, out);
  }

  // ── observation ────────────────────────────────────────────────────────────────────────────────────────────────

  // Everything at once, but for two orders that hold: the ledger is read before the instances, and each repo's
  // runners before its jobs.
  async observe(preparation) {
    const listed = this.cfg.repos.map(({ repo }) => repo);
    // The ledger is read before the instances: a row seen running was written after its insert, so its VM is in the
    // listing that follows unless it is gone. (A row whose VM is missing is confirmed with a direct read anyway.)
    const rowsRead = (async () => {
      await preparation.time('ledger.read', () => this.ledger.read());
      return preparation.time('ledger.rows', () => this.ledger.rows());
    })();
    const store = Promise.all([...this.providers].map(async ([key, api]) => {
      const ownRows = rowsRead.then((rows) => rows.filter((r) => keyOf(r, this.cfg.project) === key));
      try {
        const [inventory, awaitRows] = await Promise.all([api.observe({ rows: ownRows, preparation }), ownRows]);
        return [key, { ...inventory, instances: inventory.instances.map((i) => schedulingView(i, awaitRows)), api }];
      } catch (err) {
        if (api.name === 'gce') throw err;
        this.log(`inventory ${key}: ${err.message}`);
        return [key, { instances: [], complete: false, api }];
      }
    }));
    // Images are read beside inventory, separately per instance; a failed image does not stop other providers.
    const images = new Map([...this.providers].map(([key, api]) => {
      const image = api.readyImage(preparation).catch((err) => { this.log(`image ${key}: ${err.message}`); return null; });
      return [key, image];
    }));
    const reads = new Map(listed.map((repo) => [repo, this.readRepo(repo, preparation)]));

    // Awaited first: it is the one read whose failure fails the tick, and a rejection nobody awaits yet would end the
    // process. Every other read resolves, whatever happens to it.
    const inventories = new Map(await store);
    const rows = await rowsRead;
    for (const r of rows) if (r.state !== 'final' && !inventories.has(keyOf(r, this.cfg.project))) inventories.set(keyOf(r, this.cfg.project), { instances: [], complete: false });
    const unknown = new Set();
    for (const [key, inventory] of inventories) {
      const state = this.providerState.get(key) ?? {};
      if (!inventory.complete) {
        unknown.add(key);
        state.unknownSince ??= this.now();
        if (!state.outageLogged && this.now() - state.unknownSince >= 30 * 60_000) {
          this.error(`inventory unknown for 30 min: ${key}; reservations remain held`);
          state.outageLogged = true;
        }
      } else { delete state.unknownSince; delete state.outageLogged; }
      this.providerState.set(key, state);
    }
    const instances = [...inventories.values()].flatMap((v) => v.instances);
    const complete = inventories.get(providerKey({ provider: 'gce', account: this.cfg.project }))?.complete !== false;
    // A public exception serves only push, dispatch and scheduled runs. Any other active run drains the repo as a
    // public refusal would; an unreadable run list launches nothing without triggering a drain (docs/pool.md).
    const allowPublic = new Set(this.cfg.repos.filter((r) => r.allow_public === true).map((r) => r.repo));
    const served = [];
    const publicRepos = new Set();
    for (const [repo, read] of reads) {
      const visible = await read.visible;
      if (visible === false) publicRepos.add(repo);
      if (visible === true) served.push(repo);
      else if (visible === false && allowPublic.has(repo)) {
        const active = await read.runs;
        if (!active) {
          this.log(`no launches for ${repo} this tick: its active runs could not be read; keeping its runners`);
          served.push(repo);
          continue;
        }
        const unsafe = active.find((run) => !PUBLIC_EVENTS.includes(run.event));
        if (unsafe) {
          this.log(`refusing ${repo}: public run ${unsafe.id} has event ${unsafe.event ?? 'unknown'}`);
          await this.alert({
            title: `ci-kit alert: public repo ${repo} has an unsafe workflow trigger`,
            body: `Public repository ${repo} has active run https://github.com/${repo}/actions/runs/${unsafe.id} with event \`${unsafe.event ?? 'unknown'}\`. ` +
              'The pool serves public repositories only for push, workflow_dispatch and schedule (docs/pool.md). ' +
              'No new VMs will launch for this repo while an unsafe run is active; its idle unclaimed runners are drained. Check its workflow triggers before resuming.',
          }).catch((err) => this.log(`alert: ${err.message}`));
        } else served.push(repo);
      } else if (visible === false) this.log(`refusing ${repo}: it is public, and its entry in gce.json does not allow_public`);
      else this.log(`not serving ${repo} this tick: its visibility could not be read (${visible.message})`);
    }
    const rowOf = new Map(rows.map((r) => [r.alloc, r]));

    // Runners are listed for every repo something of ours belongs to: served repos, and every repo with a row in the
    // ledger's window, final or not. A repo being drained stays listed after its last row is final, so a runner left
    // behind (a preempted VM's, still busy until GitHub fails its job) is unregistered once it is free. A failed
    // listing leaves the repo out of `runners`.
    const byLabel = new Map();
    for (const repo of [...served, ...rows.map((r) => r.repo)]) byLabel.set(repoLabel(repo), repo);
    for (const i of instances) if (!byLabel.has(i.repoLabel) && rowOf.get(i.alloc)) byLabel.set(i.repoLabel, rowOf.get(i.alloc).repo);
    const runners = new Map();
    const listings = await Promise.all([...byLabel.values()].map(async (repo) => [repo, await (reads.get(repo)?.runners ?? this.listRunners(repo, preparation))]));
    for (const [repo, mine] of listings) if (mine) runners.set(repo, mine);
    // quota: the tick's memory of quota refusals (logic.mjs quotaScope), shared by its launches; launches: the rows they
    // wrote last, which the tick's counts read.
    const seen = { served, publicRepos, instances, complete, inventories, unknown, rows, rowOf, byLabel, runners, images, quota: [], launches: [] };

    // A VM whose job has ended says so in ci-kit/job before its guest powers off. Read beside the jobs, it serves both
    // the cover (an ended job's VM covers nothing) and the cleanup (the VM goes without waiting for its power-off).
    const reports = this.readReports(seen, preparation);
    const demand = new Map();
    const queued = [];
    const jobs = [];
    const runs = [];
    for (const repo of served) {
      const read = await reads.get(repo).jobs;
      if (!read || !runners.has(repo)) continue;
      queued.push(...queuedPoolJobs(read.jobs));
      jobs.push(...read.jobs);
      runs.push(...read.runs);
      demand.set(repo, runners.get(repo));
    }
    seen.reports = await reports;
    return { ...seen, demand, queued, jobs, runs, claimed: claimedInstances({ jobs, rows, reports: seen.reports }) };
  }

  // A repo's GitHub reads, started together: whether it is private, and its runners, then its queued and running runs
  // ({repo, id, path, event, attempt, message}), then their jobs, each with its run's workflow path. Runners are read first: a job
  // taken between the two reads then shows as not queued, never as double demand. The queued runs are listed before the
  // running ones, so a run that starts between the two listings is in the second (listed at once, each could miss it),
  // and a run in both is read once. The runs stand without their jobs: the public guard reads them even when a job read
  // fails. A failed read resolves to null (visible: to the error), logged.
  // The newest page of all runs is read beside the two filtered listings and its queued and in-progress runs joined to
  // theirs: in a GitHub Actions incident both filtered listings answered no runs while the unfiltered one held them
  // queued, and the pool sat idle. It keeps only the statuses the filtered listings ask for (a requested or pending run
  // has no job queued yet, a waiting run awaits a deployment approval, and the public guard reads every run kept).
  readRepo(repo, preparation) {
    const visible = preparation.time('github.getRepo', () => this.gh.getRepo(repo), { repo }).then((r) => r.private === true, (err) => err);
    const runners = this.listRunners(repo, preparation);
    const listed = runners.then(async (mine) => {
      if (!mine) return null;
      try {
        const [filtered, recent] = await Promise.all([
          (async () => [...(await preparation.time('github.runs.queued', () => this.gh.runsByStatus(repo, 'queued'), { repo })),
            ...(await preparation.time('github.runs.in_progress', () => this.gh.runsByStatus(repo, 'in_progress'), { repo }))])(),
          // A failed cover read leaves the filtered listings standing: it is a cover, not the source.
          preparation.time('github.runs.recent', () => this.gh.recentRuns(repo), { repo }).catch((err) => {
            this.log(`recent runs of ${repo}: ${err.message}`);
            return [];
          }),
        ]);
        // A run in several listings (one that started between them, or on the cover page too) is read once, as its
        // newest attempt: the cover page is read in parallel and can hold an attempt a filtered listing has moved past.
        const byId = new Map();
        for (const run of [...recent.filter((r) => r.status === 'queued' || r.status === 'in_progress'), ...filtered]) {
          const had = byId.get(run.id);
          if (!had || (run.run_attempt ?? 1) >= (had.run_attempt ?? 1)) byId.set(run.id, run);
        }
        return [...byId.values()];
      } catch (err) {
        this.log(`runs of ${repo}: ${err.message}`);
        return null;
      }
    });
    const runs = listed.then((all) => all && all.map((run) => ({ repo, id: run.id, path: run.path, event: run.event, attempt: run.run_attempt ?? 1, message: run.head_commit?.message })));
    const jobs = listed.then(async (all) => {
      if (!all) return null;
      try {
        const lists = await Promise.all(all.map(async (run) => {
          const jobs = await preparation.time('github.listJobs', () => this.gh.listJobs(repo, run.id), { repo, run: run.id });
          return jobs.map((j) => ({ ...j, repo, workflow: run.path }));
        }));
        return { jobs: lists.flat(), runs: await runs };
      } catch (err) {
        this.log(`jobs of ${repo}: ${err.message}`);
        return null;
      }
    });
    return { visible, runners, runs, jobs };
  }

  async listRunners(repo, preparation) {
    try {
      const mine = (await preparation.time('github.runners', () => this.gh.runners(repo), { repo })).filter((r) => /^ci-kit-(gce|ec2)-/.test(r.name));
      return new Map(mine.map((r) => [r.name, r]));
    } catch (err) {
      this.log(`runners of ${repo}: ${err.message}`);
      return null;
    }
  }

  // The legacy decisions consume only terminal evidence, keyed by runner name. A bundle's telemetry (including
  // a guest claim signal) is deliberately not a claim or retirement signal. M4 consumes the allocation-keyed map.
  async readReports(seen, preparation) {
    const runnersOf = (v) => seen.runners.get(this.repoOf(seen, v));
    const result = new Map();
    await Promise.all(this.partitions(seen).map(async (part) => {
      const allocs = reportable(part.instances, runnersOf).map((v) => ({ ...(seen.rowOf.get(v.alloc) ?? {}), alloc: v.alloc, instance: v.name, zone: v.zone }));
      if (part.api.name === 'ec2') {
        // S3 reports outlive the VM: its exit and termination can both occur between ticks. Known
        // inventory is required by partitions(); absent allocations do not depend on runner visibility.
        const live = new Set(part.instances.map(i => i.alloc));
        allocs.push(...part.rows.filter(r => r.state !== 'final' && !live.has(r.alloc)));
      }
      const reports = await part.api.readReports(allocs, preparation);
      for (const a of allocs) result.set(a.instance, reports.get(a.alloc)?.terminal ?? null);
    }));
    return result;
  }

  repoOf(seen, view) {
    return seen.rowOf.get(view.alloc)?.repo ?? view.repo ?? seen.byLabel.get(view.repoLabel) ?? null;
  }

  runnerOf(seen, repo, name) {
    return seen.runners.get(repo)?.get(name) ?? null;
  }

  // The job a runner actually held, as its row keeps it (jobRecord): from this tick's listing, else from the repo's
  // runs created since max_run_minutes before the allocation (a job can queue long after its run began, behind slow
  // jobs it needs, but no job this runner took can belong to a run older than that: GitHub would have timed it out on
  // the run's side first).
  async jobOf(seen, row) {
    const hit = seen.jobs.find((j) => j.runner_name === row.instance);
    if (hit) return jobRecord(hit);
    try {
      const since = new Date(Date.parse(row.at) - this.cfg.max_run_minutes * 60_000).toISOString();
      const heldIn = async (runs) => {
        for (const run of runs) {
          const found = (await this.gh.listJobs(row.repo, run.id)).find((j) => j.runner_name === row.instance);
          if (found) return jobRecord({ ...found, workflow: run.path });
        }
        return null;
      };
      const created = (await this.gh.runsCreatedSince(row.repo, since)).slice(0, 100);
      const listed = await heldIn(created);
      if (listed) return listed;
      // Not there: the newest page of all runs, filtered here, its runs the listing lacks in the slots left (the filtered
      // listing has answered empty for runs that existed, GitHub's Actions incident of 2026-12-02; readRepo's cover).
      const ids = new Set(created.map((r) => r.id));
      const recent = await this.gh.recentRuns(row.repo).catch((err) => {
        this.log(`recent runs of ${row.repo}: ${err.message}`);
        return [];
      });
      return await heldIn(recent.filter((r) => !ids.has(r.id) && Date.parse(r.created_at) >= Date.parse(since)).slice(0, 100 - created.length));
    } catch (err) {
      this.log(`job of ${row.instance}: ${err.message}`);
    }
    return null;
  }

  async write(row, opts) {
    try {
      await this.ledger.upsert(row, opts);
      return true;
    } catch (err) {
      this.log(`ledger ${row.alloc}: ${err.message}`);
      return false;
    }
  }

  // A busy runner's job goes on its row as soon as it is seen, with its VM's RUNNING time: a preempted VM is deleted
  // with its labels, so the row is where the job it held survives.
  async recordJobs(seen) {
    for (const row of seen.rows) {
      if (row.state === 'final' || row.job) continue;
      const job = seen.jobs.find((j) => j.runner_name === row.instance);
      if (!job) continue;
      const inst = seen.instances.find((i) => i.alloc === row.alloc);
      const next = withJob(inst && row.state !== 'deleting' ? runningRow(row, inst) : row, job);
      if (await this.write(next)) seen.rowOf.set(row.alloc, next);
    }
  }

  // A row whose insert never settled in its tick (spec M6: unknown outcomes settle after 41-121 s) learns when its
  // operation ended, from the zone's insert operations, so the slow insert's settle time outlives the tick (the
  // launcher's wait is not the operation's), and a refusal joins the row's `refused`. Until it is learned, a launching row
  // whose VM is not listed keeps its vCPUs and covers its job (planLaunches); learned refused, it is abandoned at once
  // and its runner unregistered, since no VM will come. The reads (one per zone, a few zones at once) are bounded by
  // the provider's settlement budget, and a zone not read in it, or whose read fails, waits for the next tick; the writes of what was
  // read are then all made before this returns, so no row is finalized ahead of its settlement.
  async settleInserts(seen) {
    await Promise.all(this.partitions(seen).map(async (part) => {
      const rows = part.rows.map((r) => seen.rowOf.get(r.alloc) ?? r);
      if (part.api.name === 'gce' && part.api.reconcileLaunches) {
        const settled = await part.api.reconcileLaunches(rows);
        await Promise.all([...settled].map(([alloc, result]) => this.settleInsert(seen, alloc, result)));
      } else for (const row of rows.filter((r) => r.state === 'launching')) {
        const inst = part.instances.find((i) => i.alloc === row.alloc);
        if (inst) { const next = runningRow(row, inst); if (await this.write(next)) seen.rowOf.set(row.alloc, next); continue; }
        const result = await part.api.reconcileLaunch(row);
        if (result.outcome === 'accepted' && result.instance) {
          // An accepted VM can boot and terminate before restart. Persist creation evidence (and its disk charge)
          // even though live inventory cannot contain it, then let ordinary row settlement classify its end.
          const next = runningRow(row, result.instance);
          if (await this.write(next)) seen.rowOf.set(row.alloc, next);
        }
        if (result.outcome === 'uncertain' || result.outcome === 'accepted') continue;
        const next = finalRow(row, { end: result.outcome === 'abandoned' ? 'abandoned' : 'refused', deleted: this.now(), diskGb: this.cfg.disk_gb });
        if (await this.write(next)) {
          seen.rowOf.set(row.alloc, next);
          const runner = this.runnerOf(seen, row.repo, row.instance);
          if (runner && !runner.busy) await this.gh.deleteRunner(row.repo, runner.id).catch((err) => this.log(`unregister ${row.instance}: ${err.message}`));
        }
      }
    }));
  }

  async settleInsert(seen, alloc, result) {
    const row = seen.rowOf.get(alloc) ?? seen.rows.find((r) => r.alloc === alloc);
    const insert = unsettledInsert(row);
    if (!insert || result.outcome === 'uncertain') return;
    const zone = insert.zone;
    const { outcome, error } = gceWalkResult(result);
    const metric = quotaMetric(error);
    const refused = outcome === 'capacity' || outcome === 'quota' ? [...(row.refused ?? []), { kind: outcome, zone, ...(metric ? { metric } : {}) }] : row.refused;
    let next = { ...row, ...(refused ? { refused } : {}), slow: row.slow.map((s) => (s === insert ? { ...s, outcome, done: result.done } : s)) };
    if (outcome !== 'created' && row.state === 'launching') {
      const runner = this.runnerOf(seen, row.repo, row.instance);
      if (runner) {
        await this.gh.deleteRunner(row.repo, runner.id).catch((err) => {
          if (err.status !== 404) this.log(`unregister ${row.instance}: ${err.message}; the orphan-runner rule retries`);
        });
      }
      this.log(`${row.instance}: its insert was refused (${outcome}) after its tick; abandoned`);
      next = finalRow(next, { end: 'abandoned', deleted: this.now(), diskGb: this.cfg.disk_gb, egress: this.cfg.egress });
    }
    if (await this.write(next)) seen.rowOf.set(alloc, next);
  }

  // ── cleanup ────────────────────────────────────────────────────────────────────────────────────────────────────

  async cleanInstances(seen, out) {
    const served = new Set(seen.served.map(repoLabel));
    const runnersOf = (v) => seen.runners.get(this.repoOf(seen, v));
    const actions = reviewInstances({ instances: seen.instances.filter((i) => i.provider === 'gce' || this.known(seen, i)), runnersOf, reports: seen.reports, served, now: this.now(), cfg: this.cfg });
    // Each retirement touches only its own VM, runner and row, so they run together: a VM waits for no other.
    await Promise.all(actions.map((a) => this.retire(seen, a, out)));
  }

  // Unregister first (for an idle runner: GitHub refuses a runner that just took a job, and the VM then stays), then
  // the row goes to `deleting` with its end, then the delete call, which is not waited for: the next tick finds the
  // VM gone and finalizes the row.
  async retire(seen, a, out) {
    const v = a.instance;
    const repo = this.repoOf(seen, v);
    const runner = repo && this.runnerOf(seen, repo, v.name);
    if (a.action === 'unregister-delete' || (a.unregister && runner)) {
      try {
        await this.gh.deleteRunner(repo, runner.id);
        out.unregistered.push(v.name);
      } catch (err) {
        if (err.status !== 404 && a.action === 'unregister-delete') {
          this.log(`kept ${v.name}: its runner could not be unregistered (${err.message}); it may have just taken a job`);
          return;
        }
        if (err.status !== 404) this.log(`unregister ${v.name}: ${err.message}`);
      }
    }
    const had = seen.rowOf.get(v.alloc);
    const base = runningRow(had ?? launchRow({ alloc: v.alloc, repo: repo ?? v.repoLabel, cpus: v.cpus, at: v.created, config: v.config ?? '-', egress: v.egress, provider: v.provider, account: v.account ?? this.cfg.project, reserved: v.vcpus }), v);
    const job = had?.job ?? (await this.jobOf(seen, base));
    let end = a.end;
    if (had?.state === 'deleting') end = had.end;
    else if (!had) end = 'orphan';
    else if (job && end === 'cancelled-idle') end = 'done';
    const deleting = finalRow(base, { end, deleted: this.now(), job, diskGb: this.cfg.disk_gb, egress: this.cfg.egress, state: 'deleting' });
    if (!(await this.write(deleting, { dedupe: !had }))) return; // no row, no delete: the next tick tries again
    seen.rowOf.set(v.alloc, deleting);
    try {
      await this.providerOf(v).terminate(v);
      out.deleted.push(`${v.name} (${a.reason})`);
      this.log(`deleting ${v.name} (${a.reason}, ${end})`);
    } catch (err) {
      this.log(`delete ${v.name}: ${err.message}`);
    }
    if (a.alert) {
      await this.alert({
        title: `ci-kit alert: GCE VM ${v.name} outlived its run limit`,
        body: `${v.name} (${v.machine}@${v.zone}) was older than max_run_minutes + 5 (${this.cfg.max_run_minutes} + 5 min), which Compute Engine ` +
          'should have enforced through maxRunDuration. The launcher deleted it (end max-run).',
      }).catch((err) => this.log(`alert: ${err.message}`));
    }
  }

  async settleRows(seen, out) {
    for (const part of this.partitions(seen)) await this.settleProviderRows(part, out);
  }

  async settleProviderRows(seen, out) {
    const pending = seen.rows.map((r) => seen.rowOf.get(r.alloc) ?? r).filter((r) => r.state !== 'final' && !(r.provider === 'ec2' && r.state === 'launching' && !seen.instances.some((i) => i.alloc === r.alloc)));
    const live = new Set(seen.instances.map((i) => i.alloc));
    let preempted = new Map();
    if (seen.complete && pending.some((r) => r.state !== 'deleting' && !live.has(r.alloc))) preempted = (seen.api.preemptions ? await seen.api.preemptions() : new Map());
    const current = pending.map((r) => seen.rowOf.get(r.alloc) ?? r);
    const actions = reviewRows({
      rows: current,
      instances: seen.instances,
      runnerKnown: (row) => seen.runners.has(row.repo),
      runnerOf: (row) => this.runnerOf(seen, row.repo, row.instance),
      preempted: preempted && new Set(preempted.keys()), reports: seen.reports,
      now: this.now(), cfg: this.cfg, complete: seen.complete,
    });
    for (const a of actions) {
      // A VM missing from the listing is confirmed gone before its row is finalized: another launcher may have
      // created it after this tick listed instances.
      if (a.action === 'final' && a.row.zone && (await seen.api.stillThere?.(a.row))) continue;
      if (a.action === 'running') {
        const next = runningRow(a.row, a.instance);
        if (await this.write(next)) seen.rowOf.set(a.row.alloc, next);
        continue;
      }
      const row = a.row;
      // A deleting row was looked up when it was written; only a VM that vanished on its own is looked up here.
      const job = row.job ?? (row.created && row.state !== 'deleting' ? await this.jobOf(seen, row) : null);
      let deleted = this.now();
      if (row.state === 'deleting') deleted = Date.parse(row.deleted);
      else if (a.end === 'preempted') deleted = preempted?.get(row.instance) ?? deleted;
      else if (a.end === 'max-run' && row.created) deleted = Math.min(deleted, Date.parse(row.created) + this.cfg.max_run_minutes * 60_000);
      const final = finalRow(row, { end: a.end, deleted, job, diskGb: this.cfg.disk_gb, egress: this.cfg.egress });
      if (await this.write(final)) {
        seen.rowOf.set(row.alloc, final);
        out.finalized.push(`${row.alloc} ${a.end}`);
      }
    }
  }

  async cleanRunners(seen, out) {
    const names = new Set(seen.instances.map((i) => i.name));
    for (const [repo, runners] of seen.runners) {
      for (const r of orphanRunners({ runners: [...runners.values()].filter((r) => {
        const row = [...seen.rowOf.values()].find((row) => row?.instance === r.name);
        if (row) return this.known(seen, row) && !(row.provider === 'ec2' && row.state === 'launching');
        const provider = r.name.startsWith('ci-kit-ec2-') ? 'ec2' : 'gce';
        const matching = [...seen.inventories].filter(([key]) => JSON.parse(key)[0] === provider);
        return matching.length > 0 && matching.every(([, i]) => i.complete);
      }), instanceNames: names, now: this.now(), complete: seen.complete })) {
        try {
          await this.gh.deleteRunner(repo, r.id);
          out.unregistered.push(r.name);
          this.log(`unregistered ${r.name} in ${repo}: it has no instance`);
        } catch (err) {
          if (err.status !== 404) this.log(`unregister ${r.name}: ${err.message}`);
        }
      }
    }
  }

  async cleanLeftovers(seen, out) {
    for (const part of this.partitions(seen)) out.deleted.push(...await part.api.cleanupOrphans(part, this.ledger));
  }

  // A VM that booted but whose runner never came online covers no job (logic.mjs neverOnline), and is logged at ERROR
  // each tick until the idle rule removes it: its egress may be broken, behind a NAT (egress `nat`) its region's NAT
  // missing, misconfigured or out of ports (spec M6). The entries are logged at once; the returned promise is the
  // consoles' (logConsoles), which end with `work`, the tick's launches and cleanup, at the latest, and never rejects.
  reportNeverOnline(seen, work) {
    const now = this.now();
    const named = runnersNeverOnline({ instances: seen.instances, runners: seen.runners, now, claimed: seen.claimed });
    for (const v of named) {
      const region = v.zone.replace(/-[a-z]$/, '');
      const runningSeconds = Math.round((now - v.running) / 1000);
      const check = v.egress === 'nat' ? `the Cloud NAT of ${region}` : 'its external address and GitHub\'s status';
      this.error(`runner never online: ${v.name} (${v.machine}@${v.zone}) has run ${runningSeconds} s and its runner is offline; ` +
        `it covers no job. Its egress may be broken: check ${check}`,
      { event: 'runner-never-online', instance: v.name, zone: v.zone, region, runningSeconds });
    }
    return this.logConsoles(seen, named, work);
  }

  // The tail of a never-online VM's console, logged once beside its runner-never-online entries: where its boot or its
  // runner stopped, which nothing else keeps (Cloud Logging drops the console, and the idle rule deletes the VM). Its
  // own event, so the alert's metric does not count it (gce/deploy.sh alert). Once a VM for the process's life
  // (this.consoles, forgotten once the VM is gone from a complete listing: one that missed a zone may hide it). A read
  // runs only while `work` does, the tick's launches and cleanup; one that fails or is still running when they end is
  // logged and tried again next tick, and never fails the tick. A provider without consoleTail (EC2) logs none.
  async logConsoles(seen, named, work) {
    if (seen.complete) {
      const live = new Set(seen.instances.map((i) => i.name));
      for (const name of this.consoles) if (!live.has(name)) this.consoles.delete(name);
    }
    const due = named.filter((v) => !this.consoles.has(v.name) && this.providerOf(v)?.consoleTail);
    if (!due.length) return;
    let expired = false;
    await Promise.race([
      Promise.all(due.map(async (v) => {
        try {
          const lines = await this.providerOf(v).consoleTail(v);
          if (expired) return;
          this.consoles.add(v.name);
          if (!lines) return; // gone since the listing: nothing left to read
          const tail = lines.length ? `its serial console's last ${lines.length} lines:\n${lines.join('\n')}` : 'its serial console is empty';
          this.error(`runner never online: ${v.name} (${v.machine}@${v.zone}), ${tail}`,
            { event: 'runner-never-online-console', instance: v.name, zone: v.zone, region: v.zone.replace(/-[a-z]$/, '') });
        } catch (err) {
          if (!expired) this.log(`console of ${v.name}: ${err.message}; read again next tick`);
        }
      })),
      work.then(() => { expired = true; }),
    ]);
    if (expired) this.log('never-online consoles: not all read by the end of the tick\'s launches and cleanup; the rest are read next tick');
  }

  // ── launches ───────────────────────────────────────────────────────────────────────────────────────────────────

  async launchAll(seen, out, deadline, preparation) {
    const plan = planLaunches({
      queued: seen.queued, instances: seen.instances, runners: seen.demand, now: this.now(), cfg: this.cfg, complete: seen.complete, claimed: seen.claimed,
      rows: seen.rows, unknown: seen.unknown, admission: false,
    });
    for (const job of plan.unservable) this.log(`job ${job.id} in ${job.repo} cannot run on GCE: labels ${job.labels.join(',')}`);
    out.waiting = plan.waiting.length;
    const prelaunches = (inflight) => (!seen.complete ? [] : planPrelaunches({
      runs: seen.runs, jobs: seen.jobs, rows: seen.rows, runners: seen.demand, inflight, waiting: plan.waiting.length, cfg: this.cfg, admission: false, spare: plan.spare,
    }));
    const ahead = prelaunches(plan.inflight);
    if (plan.launches.length + ahead.length === 0) return;
    const rooms = new Map();
    await Promise.all([...seen.inventories].map(async ([key, inventory]) => {
      const wait = this.after(LIMITS_WAIT_MS);
      const room = await preparation.time('limits.wait', () => Promise.race([inventory.room ?? null, wait.promise.then(() => null)]));
      wait.cancel();
      rooms.set(key, room);
    }));
    let open;
    const ctx = {
      seen, deadline, out, rooms, preparation, admission: createAdmission(seen, this.cfg), races: [], blocked: new Set(),
      untried: new Set(plan.launches), firstTried: new Promise((resolve) => { open = resolve; }),
    };
    ctx.root = ctx;
    const opened = () => {
      ctx.opened = true;
      open();
    };
    ctx.tried = (item) => {
      if (ctx.untried.delete(item) && ctx.untried.size === 0) opened();
    };
    if (ctx.untried.size === 0) opened();
    const served = await this.launchQueue(plan.launches, ctx);
    opened(); // a launch the deadline kept from starting makes no first attempt to wait for
    if (served < plan.launches.length) {
      if (ahead.length) this.log(`no pre-launch this tick: ${plan.launches.length - served} queued job(s) were not served`);
    } else {
      const later = prelaunches(ctx.admission.total());
      await this.launchQueue(later, ctx);
    }
    while (ctx.races.length) await Promise.all(ctx.races.splice(0));
    for (const room of rooms.values()) if (room) for (const [key, value] of Object.entries(room.skipped())) out.full[key] = (out.full[key] ?? 0) + value;
  }

  // Launches `items` with up to PARALLEL_LAUNCHES at once, none started past the deadline. Returns how many made a VM.
  async launchQueue(items, ctx) {
    const queue = [...items];
    let made = 0;
    const worker = async () => {
      while (queue.length && this.now() < ctx.deadline) {
        const item = queue.shift();
        const result = await this.launch(item, ctx).catch((err) => {
          this.log(`launch: ${err.message}`);
          return {};
        });
        ctx.tried(item);
        if (!result.name) { if (item.job) ctx.out.waiting += 1; continue; }
        made += 1;
        ctx.out.launched.push(result.name);
        if (result.prelaunch) ctx.out.prelaunched.push(result.name);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_LAUNCHES, queue.length) }, worker));
    ctx.out.cut += queue.length; // never started: the deadline came first
    return made;
  }

  // One allocation (spec §3a VM lifecycle 1–2): the launching row, then the JIT config, then the walk over the
  // placements' zones, spot everywhere then on demand; a size the tick's quota memory rules out everywhere makes none.
  // A definite refusal everywhere unregisters the runner and abandons the row at once; an outcome that stays unknown
  // leaves both for the cleanup rules, so a VM that does appear later is still served. For a queued `job`, or for a
  // run's pool jobs to come (`prelaunch`: {run, attempt, workflow}, which its row keeps). A race of another
  // allocation's slow insert (`race`: {of, demand}, spec M6) walks the `attempts` it was given and is never raced
  // itself. Its row keeps its walk's refusals and slow inserts (walkRecord).
  async launch(item, ctx) {
    const admissionItem = item.admissionItem ?? item;
    if (!item.race && ctx.root.globalWaiter && ctx.root.globalWaiter.item !== admissionItem) {
      if (!(await ctx.root.globalWaiter.promise)) return {};
      return this.launch(item, ctx);
    }
    const walk = providerWalk({ ...item, cfg: this.cfg, repoProviders: this.repoProviders, providers: this.providers, ec2: this.ec2, creditPreference: this.creditPreference });
    if (walk.unlisted) {
      const key = `unservable:${item.repo}:${item.job.id}`;
      if (!this.providerState.has(key)) { this.log(`unservable: ${item.repo} lists no ${walk.unlisted}`); this.providerState.set(key, true); }
      return {};
    }
    const groups = item.groups ?? walk.groups;
    let budgetBlocked = false;
    let globalBlocked = false;
    for (let index = 0; index < groups.length; index += 1) {
      if (this.now() >= ctx.deadline) break;
      const group = groups[index];
      const key = providerKey(group);
      if (!this.known(ctx.seen, group)) continue;
      const state = this.providerState.get(key) ?? {};
      if (state.deniedUntil > this.now() || ctx.blocked?.has(key)) continue;
      const room = ctx.rooms.get(key);
      const attempts = group.candidates.filter((p) => !quotaBlocks(ctx.seen.quota, p) && !this.stockouts.has(p, this.now()) && (!room || room.fits(p)));
      if (!attempts.length) {
        for (const p of group.candidates) room?.skip(p);
        this.log(`${item.job ? `job ${item.job.id}` : `run ${item.prelaunch.run}`} in ${item.repo} waits: every placement for its size is full, out of quota this tick, or recently stocked out on ${key}`);
        continue;
      }
      const alloc = this.newAllocation(ctx.seen);
      const reserved = ctx.admission.acquire(alloc, item.repo, { ...group, candidates: attempts });
      if (reserved === null) {
        budgetBlocked = true;
        globalBlocked ||= ctx.admission.total() + Math.max(...attempts.map((p) => p.vcpus)) > this.cfg.max_vcpus;
        continue;
      }
      if (ctx.root.globalWaiter?.item === admissionItem) {
        ctx.root.globalWaiter.resolve(true);
        ctx.root.globalWaiter = null;
      }
      const image = await ctx.preparation.time('images.wait', () => ctx.seen.images.get(key));
      if (!image || this.now() >= ctx.deadline) {
        ctx.admission.release(alloc);
        if (!image) this.log(`no ready image in family ${this.cfg.image_family}; demand in ${item.repo} waits on ${key}`);
        continue;
      }
      // The first admitted allocation identifies a speculative demand, including every later fallback and race.
      if (item.prelaunch && !item.prelaunch.group) item.prelaunch = { ...item.prelaunch, group: alloc };
      const result = await this.launchAllocation({ ...item, admissionItem: item.admissionItem ?? item, alloc, reserved, attempts }, { ...ctx, image, room, group, remaining: groups.slice(index + 1) });
      if (result.name || result.held || result.raced) return result;
    }
    // FIFO applies to the global budget, not a repo's cap or an unavailable provider. Check this before any
    // asynchronous wait so a younger, smaller job cannot pass an older demand that has no globally fitting walk.
    if (globalBlocked && !item.race && !ctx.root.globalWaiter) {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      ctx.root.globalWaiter = { item: admissionItem, promise, resolve };
    }
    // Cleanup runs beside launches. Only demands declined by a budget wait for it, then retry admission once:
    // a row finalized in this tick releases both debits without delaying the first launches that already fit.
    if (budgetBlocked && !item.afterCleanup) {
      try { await ctx.seen.cleaning; } catch (err) { ctx.root.globalWaiter?.resolve(false); throw err; }
      return this.launch({ ...item, admissionItem, afterCleanup: true }, ctx);
    }
    if (ctx.root.globalWaiter?.item === admissionItem) ctx.root.globalWaiter.resolve(false);
    return {};
  }

  newAllocation(seen) {
    let alloc;
    do { alloc = allocationId(this.now(), this.random); } while (seen.rowOf.has(alloc));
    seen.rowOf.set(alloc, null);
    return alloc;
  }

  async launchAllocation(item, ctx) {
    const { repo, cpus, job, prelaunch, race } = item;
    const { seen, deadline, out, image, preparation } = ctx;
    const purpose = job ? `job ${job.id}` : `run ${prelaunch.run}'s cpus-${cpus} pre-launch`;
    const what = race ? `the race of ${seen.rowOf.get(race.of)?.instance ?? race.of} for ${purpose}` : purpose;
    const attempts = item.attempts;
    const { group } = ctx;
    const api = group.api;
    const at = this.now();
    const alloc = item.alloc;
    const name = providerRunnerName(group.provider, alloc);
    const reserved = item.reserved;
    // A proposed race changes the original walk only once this allocation has both budgets and can open its row.
    // Its original may have settled while admission or the image was awaited; then no child is opened.
    if (item.onAdmitted && !item.onAdmitted()) { ctx.admission.release(alloc); return {}; }
    let row = launchRow({ alloc, repo, cpus, at, config: this.config, egress: this.cfg.egress, prelaunch, race, reserved,
      provider: group.provider, account: group.account, image: image.id, image_commit: image.manifest['ci-kit-commit'], credit_policy: group.creditPolicy });
    // Acquire happened synchronously before entering this function. Do not release a reservation after an
    // ambiguous ledger failure: its row may have landed, and a later tick must count the same allocation once.
    seen.rowOf.set(alloc, row);
    await preparation.time('ledger.launching', () => this.ledger.upsert(row), { repo, instance: name });
    let jit;
    try {
      jit = await preparation.time('github.jitConfig', () => this.gh.jitConfig(repo, jitRequest(alloc, cpus, group.provider)), { repo, instance: name });
    } catch (err) {
      this.log(`jit for ${what} in ${repo} (${name}): ${err.message}`);
      const final = finalRow(row, { end: 'abandoned', deleted: this.now(), diskGb: this.cfg.disk_gb, egress: this.cfg.egress });
      if (await this.write(final)) { seen.rowOf.set(alloc, final); ctx.admission.release(alloc); }
      return { held: seen.rowOf.get(alloc).state !== 'final' };
    }
    // The tick's deadline stops new attempts; an attempt already started waits for its operation up to its own
    // deadline, since giving up early saves nothing (the operation runs on) and only defers what it decides. An
    // operation that outlives that wait is uncertain, reconciled now, and if still unsettled left for the next tick.
    // An insert still unsettled RACE_AFTER_MS after it was sent may start this allocation's one race (raceSlowInsert);
    // once it has, the walk makes no further attempt. Only a definite outcome settles an insert: one whose wait ended
    // before its operation did (unknown, and still running when reconciled) stays pending, and the launch waits, within
    // the tick, for its race to be decided (unsettled).
    let raced = false;
    let acceptedId;
    // The writes of this row's pending inserts, each made before a race could start, in the order of its attempts: one
    // still in flight when its attempt is refused and the walk sends the next must land before the next one's, and all
    // before the walk's result.
    let marking = Promise.resolve(true);
    let unsettled = null; // {settle, decision, fired}: the last attempt, while its outcome is unknown
    const result = await walkPlacements(attempts, {
      attempt: async (p) => {
        out.firstInsert ??= iso(this.now());
        const sent = this.now();
        const slow = race ? null : this.after(RACE_AFTER_MS);
        if (group.provider === 'ec2') {
          const next = { ...row, zone: p.zone, client_token: `${alloc}-${attempts.indexOf(p) + 1}`, sent_at: iso(sent),
            price: p.price, disk_gb: p.disk.sizeGB, region: p.region, zone_id: p.zoneId, machine: p.machine, provisioning: p.provisioning };
          // The preceding attempt's delayed race marker must land before these reconciliation coordinates.
          await (marking = marking.then(async () => {
            await this.ledger.upsert(next);
            row = next;
            seen.rowOf.set(alloc, row);
          }));
        }
        const insert = api.launch(row, p, jit.encoded_jit_config).then((result) => {
          if (result.outcome === 'denied') {
            const key = providerKey(group);
            this.providerState.set(key, { ...this.providerState.get(key), deniedUntil: this.now() + 10 * 60_000 });
            this.error(`denied ${key}: ${result.detail}`);
          }
          if (result.outcome === 'throttled') ctx.blocked.add(providerKey(group));
          if (result.outcome === 'accepted') acceptedId = result.id;
          if (result.outcome !== 'accepted') throw Object.assign(result.error ?? new Error(result.detail), { launchResult: result });
        });
        ctx.tried(item.admissionItem ?? item);
        let pending = true;
        let decided;
        const decision = new Promise((resolve) => { decided = resolve; });
        const settle = () => {
          pending = false;
          slow?.cancel();
          decided();
        };
        slow?.promise.then(() => this.raceSlowInsert({
          item, row, attempt: p, sent, attempts, stillPending: () => pending && !raced,
          hold: (write) => (marking = marking.then(write)),
          start: () => { raced = true; },
        }, ctx)).catch((err) => this.log(`race of ${name}: ${err.message}`)).finally(decided);
        try {
          const done = await insert;
          settle();
          return done;
        } catch (err) {
          if (race || insertOutcome(err) !== 'unknown') settle();
          else unsettled = { settle, decision, fired: slow.promise };
          throw err;
        }
      },
      reconcile: async (p, err) => {
        const settled = gceWalkResult(await api.reconcileLaunch({ ...row, zone: p.zone, operation: err?.operation }));
        if (settled.outcome !== 'unknown') unsettled?.settle();
        return settled;
      },
      now: this.now, deadline, quota: seen.quota, stockouts: this.stockouts, raced: () => raced, room: ctx.room,
      order: group.candidates, // what launch() dropped as stocked out is still renewed by a refusal past it
    });
    if (result.stop === 'deadline') out.cut += 1;
    if (unsettled) {
      // Its race is decided by the tick's deadline at the latest; a race that cannot start yet (a queued job not yet
      // tried) is given up rather than holding this launch's place while that job waits for one.
      if (result.stop === 'unknown') {
        const left = this.after(Math.max(0, deadline - this.now()));
        await Promise.race([unsettled.decision, left.promise, unsettled.fired.then(() => (ctx.root.opened ? NEVER : undefined))]);
        left.cancel();
      }
      unsettled.settle();
    }
    await marking;
    out.inserts.push(...result.tried.map((t) => ({
      zone: t.zone, machine: t.machine, provisioning: t.provisioning, outcome: t.outcome, seconds: t.outcome === 'unknown' ? null : Math.round(t.ms / 100) / 10,
    })));
    const walked = { ...row, ...walkRecord(result.tried) };
    const tried = result.tried.map((t) => `${t.machine}/${t.provisioning}@${t.zone}: ${t.outcome}`).join(', ');
    if (result.placement) {
      const p = result.placement;
      const after = result.tried.length > 1 ? ` after ${tried}` : '';
      if (race) this.log(`raced ${name} (${p.machine}, ${p.provisioning}, ${p.zone}) against ${seen.rowOf.get(race.of)?.instance ?? race.of} for ${purpose} in ${repo}${after}`);
      else if (job) this.log(`launched ${name} (${p.machine}, ${p.provisioning}, ${p.zone}) for job ${job.id} in ${repo}${after}`);
      else this.log(`pre-launched ${name} (${p.machine}, ${p.provisioning}, ${p.zone}) for run ${prelaunch.run} (${prelaunch.workflow}) in ${repo}${after}`);
      const running = runningRow(walked, { ...p, id: acceptedId, diskType: p.disk?.type ?? p.placement?.disk_type, created: this.now() });
      if (await this.write(running)) seen.rowOf.set(alloc, running);
      seen.launches.push(running);
      this.log(`placed ${name} ${group.provider}/${group.account} for ${purpose} in ${repo}`);
      return { name, prelaunch: Boolean(prelaunch) && !race };
    }
    if (result.stop === 'unknown') {
      // The row keeps the insert that never settled: until a later tick learns its end (settleInserts), the allocation
      // keeps its vCPUs and covers its job (planLaunches), since its VM may still appear.
      this.log(`${name}: insert outcome unknown (${tried}); the next ticks settle it`);
      if (await this.write(walked)) seen.rowOf.set(alloc, walked);
      seen.launches.push(walked);
      return { held: true };
    }
    if (raced) this.log(`${name}: not created (${tried}); its race serves ${what}`);
    else this.log(`${name}: not created (${result.stop}: ${tried}); ${what} waits`);
    const ended = finalRow(walked, { end: result.stop === 'exhausted' || result.stop === 'failed' ? 'refused' : 'abandoned', deleted: this.now(), diskGb: this.cfg.disk_gb, egress: this.cfg.egress });
    // Persist definite exhaustion first. A crash at unregister then leaves a final row the five-minute orphan
    // rule can recognize, not a launching row protected as uncertain. A failed final write releases neither debit.
    if (!(await this.write(ended))) { seen.launches.push(walked); return { held: true, raced }; }
    seen.rowOf.set(alloc, ended);
    ctx.admission.release(alloc);
    await this.gh.deleteRunner(repo, jit.runner.id).catch((err) => {
      if (err.status !== 404) this.log(`unregister ${name}: ${err.message}; the orphan-runner rule retries`);
    });
    seen.launches.push(ended);
    return { raced };
  }

  // The race of an insert still unsettled RACE_AFTER_MS after it was sent (spec M6): once every queued job's launch has
  // made its first attempt, if the insert is still pending, a second allocation of the same size walks the attempts
  // after it in other zones (raceAttempts), another region first and on demand only after spot, reserving its vCPUs
  // like any launch. None starts past the tick's deadline, beyond max_vcpus, or with no attempt left; an allocation
  // races at most once, and a race never races. Before the race's own row, runner and insert, the original's row is
  // written with its pending insert, and the race's row is written before its runner and insert: a launcher that
  // restarts meanwhile counts both (planLaunches, pendingAllocation).
  async raceSlowInsert({ item, row, attempt, sent, attempts, stillPending, hold, start }, ctx) {
    await ctx.firstTried;
    if (!stillPending()) return;
    const name = row.instance;
    const ranked = raceAttempts(attempts, attempt);
    const next = ranked.filter((p) => !quotaBlocks(ctx.seen.quota, p) && !this.stockouts.has(p, this.now()) && (!ctx.room || ctx.room.fits(p)));
    // The race's group keeps the remembered stock-outs (launch() drops them again) so its refusals renew them too.
    const groups = [...(next.length ? [{ ...ctx.group, candidates: ranked }] : []), ...ctx.remaining];
    const unsettled = `${name}: its insert in ${attempt.zone} is unsettled after ${RACE_AFTER_MS / 1000} s`;
    if (!groups.length || this.now() >= ctx.deadline) {
      this.log(`${unsettled}; no race (${!groups.length ? 'no other zone left to try' : 'the tick\'s budget is spent'})`);
      return;
    }
    const pending = { ...row, slow: [{ zone: attempt.zone, outcome: 'unknown', sent: iso(sent) }] };
    const marked = hold(async () => { const written = await this.write(pending); if (written) ctx.seen.rowOf.set(row.alloc, pending); return written; });
    if (!(await marked) || !stillPending()) { this.log(`${unsettled}; no race (its pending insert could not be written or settled meanwhile)`); return; }
    let admitted = false;
    const onAdmitted = () => {
      if (admitted) return true; // a definitely refused child's fallback is still this race's demand
      if (!stillPending()) return false;
      admitted = true;
      start();
      return true;
    };
    const demand = item.job ? { job: item.job.id } : { run: item.prelaunch.run, attempt: item.prelaunch.attempt };
    const racing = { repo: item.repo, cpus: item.cpus, job: item.job, prelaunch: item.prelaunch, race: { of: row.alloc, demand }, groups, onAdmitted };

    ctx.races.push(this.launch(racing, ctx).then((r) => {
      if (!r.name) { this.log(`${unsettled}; no race (no placement admitted or accepted)`); return; }
      ctx.out.launched.push(r.name);
      ctx.out.raced.push(`${r.name} for ${name}`);
    }, (err) => this.log(`race of ${name}: ${err.message}`)));
  }

  // ── reruns ────────────────────────────────────────────────────────────────────────────────────────────────────
  // A row that ended preempted while it held a job owes that job's run a rerun (ledger.mjs finalRow), which GitHub
  // allows only once the run has completed. Each run owed one is read (a conditional read, free while unchanged) at
  // the cadence above, the least recently read first, and once completed its rows are settled: a run that failed in
  // the attempt the job ran in, below the attempt cap, in a repo still served and for an event served, whose job
  // failed because its runner was lost (notLost), is rerun: the one job (with the jobs that need it) when one is
  // owed, its failed jobs when several are. Anything else is dropped with its reason. A fired rerun moves the run's
  // attempt on, so no attempt is rerun twice whatever overlapping ticks or a restart do; a rerun GitHub refuses
  // because the run is running again (another launcher's won) stays owed, and a later read settles it from the
  // attempt it shows. A transient failure also leaves it owed; a row leaves the store's window 26 h after it ended.
  async settleReruns(seen) {
    const runs = new Map();
    for (const r of seen.rowOf.values()) {
      if (r?.state !== 'final' || r.rerun?.state !== 'owed') continue;
      const key = `${r.repo}#${r.job.run}`;
      runs.set(key, [...(runs.get(key) ?? []), r]);
    }
    for (const key of this.rerunChecks.keys()) if (!runs.has(key)) this.rerunChecks.delete(key);
    const last = (key) => this.rerunChecks.get(key) ?? -Infinity;
    const due = [...runs].filter(([key]) => this.now() - last(key) >= RERUN_EVERY_MS).sort(([a], [b]) => last(a) - last(b));
    const deadline = this.now() + RERUN_BUDGET_MS;
    for (const [key, rows] of due.slice(0, RERUN_RUNS_PER_TICK)) {
      if (this.now() >= deadline) break;
      this.rerunChecks.set(key, this.now());
      if ((await this.settleRun(seen, rows, deadline)) === CUT) this.rerunChecks.delete(key);
    }
  }

  // Returns CUT when the sweep's budget ran out before the run was settled.
  async settleRun(seen, rows, deadline) {
    const { repo, job: { run: id } } = rows[0];
    const go = () => { if (this.now() >= deadline) throw CUT; };
    const settle = async (row, rerun) => {
      try {
        const next = await this.ledger.settleRerun(row, { ...rerun, at: iso(this.now()) });
        if (next) seen.rowOf.set(row.alloc, next);
      } catch (err) {
        this.log(`ledger ${row.alloc}: ${err.message}`);
      }
    };
    const drop = async (reason, list = rows) => {
      for (const row of list) {
        go();
        this.log(`rerun: none for ${row.job.name} (${row.job.id}) in ${repo}, lost with ${row.instance}: ${reason}`);
        await settle(row, { state: 'dropped', reason });
      }
    };
    try {
      if (!this.cfg.repos.some((r) => r.repo === repo)) return await drop('not served');
      let run;
      try {
        go();
        run = await this.gh.getRun(repo, id);
      } catch (err) {
        if (err.status === 404) return await drop(`run ${id} not found`);
        throw err;
      }
      if (run.status !== 'completed') return;
      if (run.run_attempt >= RERUN_ATTEMPT_CAP) return await drop('attempt cap');
      if (seen.publicRepos.has(repo) && !PUBLIC_EVENTS.includes(run.event)) return await drop('not served');
      if (!seen.served.includes(repo)) return; // not served this tick (its visibility unread, say): a later read decides
      const lost = [];
      for (const row of rows) {
        go();
        const job = await this.gh.getJob(repo, row.job.id);
        const reason = job.run_attempt !== run.run_attempt ? `run ${id} is at attempt ${run.run_attempt}, the job ran in ${job.run_attempt}`
          : run.conclusion !== 'failure' ? `run ${id} ${run.conclusion}`
            : job.conclusion !== 'failure' ? `job ${job.conclusion}`
              : await this.notLost(repo, job, Date.parse(row.deleted), go);
        if (reason) await drop(reason, [row]);
        else lost.push(row);
      }
      if (!lost.length) return;
      const how = lost.length === 1 ? 'job' : 'failed-jobs';
      go();
      try {
        if (how === 'job') await this.gh.rerunJob(repo, lost[0].job.id);
        else await this.gh.rerunFailedJobs(repo, id);
      } catch (err) {
        if (!err.status || err.status >= 500 || isRateLimited(err)) throw err;
        if (err.status === 409 || /already running/i.test(err.message)) {
          this.log(`rerun of run ${id} in ${repo}: ${err.message}; it is running again, so a later read settles it`);
          return;
        }
        this.error(`rerun of run ${id} in ${repo} refused: ${err.message}`, { event: 'rerun-refused', repo, run: id });
        return await drop(`refused: ${err.message}`, lost);
      }
      const jobs = lost.map((r) => `${r.job.name} (${r.job.id}, lost with ${r.instance})`).join(', ');
      this.log(`rerun: run ${id} attempt ${run.run_attempt} in ${repo}, ${how === 'job' ? 'its job' : 'its failed jobs'} for ${jobs}`);
      for (const row of lost) await settle(row, { state: 'fired', attempt: run.run_attempt, how });
    } catch (err) {
      if (err === CUT) return CUT;
      this.log(`rerun of run ${id} in ${repo}: ${err.message}; owed still`);
    }
  }

  // Why a failed job's end was not its runner's loss (logic.mjs lostRunner), or null when it was. Its log is read only
  // when only the log can tell. A read that fails transiently (no answer, a 5xx, a 408, a 429 or the rate limit)
  // throws, leaving the rerun owed for the next read; one GitHub refuses (a 404 or 410: no log to read) proves nothing,
  // so the job is not rerun.
  async notLost(repo, job, preemptedAt, go) {
    const lost = lostRunner(job, preemptedAt);
    if (lost !== null) return lost ? null : 'not a lost runner';
    go();
    let log;
    try {
      log = await this.gh.jobLog(repo, job.id);
    } catch (err) {
      if (!err.status || err.status >= 500 || [408, 429].includes(err.status) || isRateLimited(err)) throw err;
      this.log(`rerun: the log of ${job.name} (${job.id}) in ${repo} is unread: ${err.message}`);
      return 'not a lost runner (its log unread)';
    }
    return shutdownSignalled(log) ? null : 'not a lost runner';
  }

  // ── the daily line ─────────────────────────────────────────────────────────────────────────────────────────────

  async daily(seen) {
    const now = this.now();
    const into = now % (24 * 3600_000);
    if (into < DAILY_AFTER_MS || into >= DAILY_WITHIN_MS) return;
    const yesterday = day(now - 24 * 3600_000);
    try {
      if (this.ledger.hasDaily(yesterday)) return;
      const nat = await this.provider.natOf?.(yesterday);
      if (await this.ledger.postDaily(dailyLine([...seen.rowOf.values()].filter(Boolean), yesterday, this.config, nat))) this.log(`ledger: daily line for ${yesterday}`);
    } catch (err) {
      this.log(`daily line: ${err.message}`);
    }
  }
}

