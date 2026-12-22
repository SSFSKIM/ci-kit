#!/usr/bin/env node
// Where this machine's heavy jobs should run (docs/placement.md).
//
//   node place/cli.mjs hook [<owner pid>]   the PreToolUse hook's work: the event on stdin, an answer only to refuse
//   node place/cli.mjs check '<command>'    what it would say about a command, run from the current directory
//   node place/cli.mjs status               settings, this machine's state, the jobs on it, the mini's state
//   node place/cli.mjs report [<hours>]     what was decided in the last hours (24), and what jobs were seen to take
//   node place/cli.mjs watch                records what running heavy jobs take, until there are none
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { consider } from './consider.mjs';
import { advice } from './decide.mjs';
import { estimateFor, LIMITS } from './estimate.mjs';
import { heavyJobs, readMachine, readMini, readProcesses } from './machine.mjs';
import { findRepo } from './repo.mjs';
import { enforces, openStore, readSettings } from './store.mjs';
import { watch, watching } from './watch.mjs';

// The hook's own limit, past which the command runs undecided. While a session waits it is inside hooks.json's 10 s;
// in the background, a machine too busy to answer sooner is worth hearing from.
const DEADLINE = { enforce: 9000, observe: 60_000 };

function noteError(error) {
  try {
    openStore().append('errors.jsonl', { at: Date.now(), error: String(error?.stack ?? error).slice(0, 2000) });
  } catch { /* nowhere to say it */ }
}

async function hook(owner) {
  const settings = readSettings();
  const limit = DEADLINE[settings.mode] ?? DEADLINE.enforce;
  setTimeout(() => {
    noteError(`no decision in ${limit} ms`);
    process.exit(0);
  }, limit).unref();
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const event = JSON.parse(input);
  const command = event.tool_input?.command;
  if (typeof command !== 'string' || settings.mode === 'off') return;
  const store = openStore();
  const started = Date.now();
  const found = await consider(command, { cwd: event.cwd ?? process.cwd(), owner, store, host: settings.mini, admit: true });
  if (!found) return;
  const enforced = enforces(settings, found.repo);
  const elsewhere = found.heavy.filter((job) => job.decision.place !== 'here');
  const refused = enforced && elsewhere.length > 0;
  // The command's text stays out of the log, since it can hold secrets: the tool call's id finds it in the transcript.
  store.append('decisions.jsonl', {
    at: started, ms: Date.now() - started, session: event.session_id, call: event.tool_use_id, mode: enforced ? 'enforce' : 'observe', refused,
    ...(found.override === null ? {} : { override: found.override }),
    machine: found.machine, running: found.running.map(({ kind, mb, peak_mb }) => ({ kind, mb, peak_mb })),
    jobs: found.heavy.map(({ kind, tool, repo, estimate, decision }) => ({ kind, tool, repo, ...estimate, ...decision })),
  });
  if (!refused && !watching(store)) spawn(process.execPath, [fileURLToPath(import.meta.url), 'watch'], { detached: true, stdio: 'ignore', cwd: '/' }).unref();
  if (refused) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: advice(elsewhere) } }));
  }
}

const pad = (rows) => {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => String(row[i]).length)));
  return rows.map((row) => row.map((cell, i) => String(cell).padEnd(widths[i])).join('  ').trimEnd()).join('\n');
};

function describe(machine) {
  return `${machine.available_mb} MB to give, load ${machine.load.toFixed(0)} on ${machine.cores} cores, ${machine.decompress_mb_s} MB/s decompressed, ${machine.swapout_mb_s} MB/s swapped out`;
}

async function check(command) {
  const found = await consider(command, { cwd: process.cwd(), store: openStore(), host: readSettings().mini });
  if (!found) return console.log('no heavy job in it');
  console.log(`machine: ${describe(found.machine)}`);
  for (const { kind, tool, estimate, decision } of found.heavy) {
    console.log(`${kind} (${tool}): ${estimate.peak_mb} MB, ${estimate.cores} cores, ${estimate.seconds} s (${estimate.seen} seen) -> ${decision.place}${decision.command ? `: ${decision.command}` : ''} (${decision.why})`);
  }
}

async function status() {
  const store = openStore();
  const settings = readSettings();
  const [machine, procs] = await Promise.all([readMachine(store), readProcesses()]);
  const jobs = heavyJobs(procs);
  console.log(`mode: ${settings.mode}${settings.repos.length > 0 ? ` (only ${settings.repos.join(', ')})` : ''}`);
  console.log(`machine: ${describe(machine)}`);
  if (settings.mini) console.log(`mini: ${(await readMini(settings.mini, store, LIMITS)).why}`);
  console.log(`watcher: ${watching(store) ? 'running' : 'not running'}`);
  console.log(jobs.length === 0 ? 'heavy jobs: none' : pad([['pid', 'kind', 'tool', 'MB', 'peak MB', 'CPU s', 'repo'],
    ...jobs.map((job) => [job.pid, job.kind, job.tool, job.mb, job.peak_mb, Math.round(job.cpu), findRepo(job.cwd || '/')?.name ?? '-'])]));
}

function report(hours) {
  const store = openStore();
  const since = Date.now() - hours * 3600 * 1000;
  const decisions = store.readLog('decisions.jsonl').filter((entry) => entry.at >= since);
  const places = ['here', 'linux', 'mini', 'hosted-mac', 'wait'];
  const byKind = new Map();
  for (const { jobs } of decisions) {
    for (const { kind, place } of jobs) {
      const row = byKind.get(kind) ?? Object.fromEntries(places.map((p) => [p, 0]));
      row[place]++;
      byKind.set(kind, row);
    }
  }
  const refused = decisions.filter((entry) => entry.refused).length;
  const kept = decisions.filter((entry) => entry.override !== undefined).length;
  console.log(`${decisions.length} heavy commands in ${hours} h: ${refused} refused, ${kept} kept here by the agent, the rest ran as they were`);
  if (byKind.size > 0) console.log(pad([['kind', ...places], ...[...byKind].sort().map(([kind, row]) => [kind, ...places.map((p) => row[p])])]));
  const observed = store.readLog('observed.jsonl');
  const groups = Map.groupBy(observed.filter((job) => job.at >= since), (job) => `${job.repo ?? '-'} ${job.kind}`);
  if (groups.size > 0) {
    console.log('\nwhat heavy jobs took here, and what is now expected of the next');
    console.log(pad([['repo', 'kind', 'jobs', 'largest MB', 'expected MB', 'expected s'], ...[...groups].sort().map(([key, jobs]) => {
      const { repo, kind } = jobs[0];
      const next = estimateFor(kind, repo, { observed });
      return [...key.split(' '), jobs.length, Math.max(...jobs.map((job) => job.peak_mb)), next.peak_mb, next.seconds];
    })]));
  }
}

const [verb, argument] = process.argv.slice(2);
if (verb === 'hook') {
  // Nothing that goes wrong here may cost a session its command: no output and exit 0 let it run.
  hook(Number(argument) || null).catch(noteError).finally(() => process.exit(0));
} else if (verb === 'check' && argument) await check(argument);
else if (verb === 'status') await status();
else if (verb === 'report') report(Number(argument) || 24);
else if (verb === 'watch') await watch(openStore());
else {
  console.error("usage: place/cli.mjs check '<command>' | status | report [<hours>] | watch");
  process.exitCode = 2;
}
