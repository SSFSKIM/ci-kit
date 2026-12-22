#!/usr/bin/env node
// Where this machine's heavy jobs should run (docs/placement.md).
//
//   node place/cli.mjs hook <mode> <owner pid>   for hooks/place.sh: the event on stdin, an answer only to refuse
//   node place/cli.mjs check '<command>'    what it would say about a command, run from the current directory
//   node place/cli.mjs status               settings, this machine's state, the jobs on it, the mini's state
//   node place/cli.mjs report [<hours>]     what was decided in the last hours (24), and what jobs were seen to take
//   node place/cli.mjs watch                records what running heavy jobs take, until there are none
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { consider } from './consider.mjs';
import { advice, explain, MINI } from './decide.mjs';
import { estimateFor, LIMITS } from './estimate.mjs';
import { heavyJobs, readMachine, readMini, readProcesses } from './machine.mjs';
import { findRepo } from './repo.mjs';
import { enforces, openStore, readSettings } from './store.mjs';
import { watch, watching } from './watch.mjs';

// How long the hook looks for an answer before the command runs undecided: inside hooks.json's 10 s while a session
// waits; longer in the background, where a machine too busy to answer sooner is worth hearing from.
const DEADLINE = { enforce: 9000, observe: 60_000 };

// The logs hold nothing written in a command, nor any error's message, which can quote one (docs/placement.md).
const ERRORS = ['SyntaxError', 'TypeError', 'RangeError', 'ReferenceError'];
function noteError(error) {
  const code = [error?.code, error?.name].find((c) => ERRORS.includes(c) || /^E[A-Z0-9_]{2,40}$/.test(c)) ?? 'other';
  try {
    openStore().append('errors.jsonl', { at: Date.now(), code });
  } catch { /* nowhere to say it */ }
}
const id = (value) => (/^[\w-]{1,100}$/.test(value) ? value : null);

// mode: how hooks/place.sh called it, enforce when the command waits for the answer
async function hook(mode, owner) {
  setTimeout(() => {
    noteError({ code: 'EDEADLINE' });
    process.exit(0);
  }, DEADLINE[mode]).unref();
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const event = JSON.parse(input);
  const command = event.tool_input?.command;
  if (typeof command !== 'string') return;
  const settings = readSettings();
  const store = openStore();
  const at = Date.now();
  const found = await consider(command, {
    cwd: event.cwd ?? process.cwd(), owner, started: mode !== 'enforce', enforces: (repo) => mode === 'enforce' && enforces(settings, repo), store, host: settings.mini, admit: true,
  });
  if (!found) return;
  const { heavy, machine, running, kept, refused } = found;
  store.rotate('dropped.jsonl'); // hooks/place.sh only adds to it
  store.append('decisions.jsonl', {
    at, ms: Date.now() - at, session: id(event.session_id), call: id(event.tool_use_id), mode, refused, kept, machine,
    running: running.map(({ kind, mb, peak_mb }) => ({ kind, mb, peak_mb })),
    jobs: heavy.map(({ repo, kind, tool, enforced, estimate, decision: { place, reason, mini } }) => ({ repo, kind, tool, enforced, ...estimate, place, reason, ...(mini && { mini }) })),
  });
  if (refused) {
    const text = advice(heavy.filter((job) => job.enforced && job.decision.place !== 'here'));
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: text } }));
  } else if (!watching(store)) spawn(process.execPath, [fileURLToPath(import.meta.url), 'watch'], { detached: true, stdio: 'ignore', cwd: '/' }).unref();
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
  for (const { repo, kind, tool, estimate, decision } of found.heavy) {
    console.log(`${repo ?? '-'} ${kind} (${tool}): ${estimate.peak_mb} MB, ${estimate.cores} cores, ${estimate.seconds} s (${estimate.seen} seen) -> ${decision.place}${decision.command ? `: ${decision.command}` : ''} (${explain(decision)})`);
  }
}

async function status() {
  const store = openStore();
  const settings = readSettings();
  const [machine, procs] = await Promise.all([readMachine(store), readProcesses()]);
  const jobs = heavyJobs(procs);
  console.log(`mode: ${settings.mode}${settings.repos.length > 0 ? ` (only ${settings.repos.join(', ')})` : ''}`);
  console.log(`machine: ${describe(machine)}`);
  if (settings.mini) console.log(`mini: ${MINI[(await readMini(settings.mini, store, LIMITS)).code]}`);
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
  const kept = decisions.filter((entry) => entry.kept).length;
  const dropped = store.readLog('dropped.jsonl').filter((entry) => entry.at >= since).length;
  const errors = store.readLog('errors.jsonl').filter((entry) => entry.at >= since).length;
  console.log(`${decisions.length} heavy commands in ${hours} h: ${refused} refused, ${kept} kept here by the agent, the rest ran as they were`);
  if (dropped + errors > 0) console.log(`not decided, so run as they were: ${dropped} candidates dropped while others were being weighed, ${errors} that failed or took too long`);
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

const [verb, argument, owner] = process.argv.slice(2);
if (verb === 'hook') {
  // Nothing that goes wrong here may cost a session its command: no output and exit 0 let it run.
  hook(argument === 'enforce' ? 'enforce' : 'observe', Number(owner) || null).catch(noteError).finally(() => process.exit(0));
} else if (verb === 'check' && argument) await check(argument);
else if (verb === 'status') await status();
else if (verb === 'report') report(Number(argument) || 24);
else if (verb === 'watch') await watch(openStore());
else {
  console.error("usage: place/cli.mjs check '<command>' | status | report [<hours>] | watch");
  process.exitCode = 2;
}
