import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { T0, asnShape, desktop, iso, minute, runnerAgent, terminal, withWindow } from './fake-mac-desktop.mjs';

// The dialog watcher (mac/hooks/dialog-watch.sh) on a faked desktop (fake-mac-desktop.mjs). Each `watch` is one run of
// the LaunchAgent, a minute after the run before unless told `at` (seconds after T0); `hook` is a job's start.
const macOnly = { skip: process.platform !== 'darwin' };
const hooks = fileURLToPath(new URL('../mac/hooks/', import.meta.url));
const uid = String(process.getuid());
const alertURL = 'https://github.com/SSFSKIM/ci-kit-sandbox/issues/42';
const argValue = (call, flag) => call[call.indexOf(flag) + 1];
const creates = (run) => run.ghCalls.filter((call) => call[1] === 'create');
const security = asnShape('SecurityAgent', 'com.apple.SecurityAgent', 4711);
const notification = asnShape('UserNotificationCenter', 'com.apple.UserNotificationCenter', 4712);
const keychainRequest = '2026-10-17 05:12:01.000 Df security[101:201] [com.apple.security] SecKeychainCopyMatching: client request';
const clearReads = (run, n = 3) => { for (let i = 0; i < n; i++) run = run.watch(terminal); return run; };
const opened = (options) => { const d = desktop(options); d.watch(security, { at: 0 }); return d.watch(security, { at: 60 }); };

test('a quiet desktop costs the frontmost read and nothing else', () => {
  const run = desktop().watch(terminal);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.log, '');
  assert.equal(run.stateText, null);
  for (const calls of [run.ghCalls, run.logCalls, run.launchctl, run.python]) assert.deepEqual(calls, []);
});

test('one read of a dialog is not an episode; the next read that still sees it opens one, from the first read', () => {
  const d = desktop({ logOutput: keychainRequest });
  const first = d.watch(security, { at: 0 });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual([first.state.phase, first.state.name, first.state.since], ['pending', 'SecurityAgent', iso(T0)]);
  assert.deepEqual(first.ghCalls, []);
  assert.deepEqual(first.logCalls, [], 'no attribution for a single read');
  const gone = d.watch(terminal, { at: 60 });
  assert.equal(gone.stateText, null, 'a dialog dismissed within the minute opens nothing');
  assert.deepEqual(gone.ghCalls, []);
  d.watch(security, { at: 120 });
  const open = d.watch(security, { at: 180 });
  assert.deepEqual([open.state.phase, open.state.since, open.state.issue], ['open', iso(T0 + 120), alertURL]);
  assert.equal(creates(open).length, 1);
  const [create] = creates(open);
  assert.equal(argValue(create, '--title'), `ci-kit alert: mini: SecurityAgent since ${minute(T0 + 120)} (security request from security)`);
  const body = argValue(create, '--body');
  for (const line of [`First seen: ${iso(T0 + 120)}`, 'Opened by: the dialog watcher (two reads in a row)', `Source line: ${keychainRequest}`, 'Run id: -']) {
    assert.ok(body.includes(`${line}\n`), line);
  }
  assert.match(open.log, /dialog-watch run=- job=- frontmost is SecurityAgent since .*; the episode opens/);
});

test('reads more than 150 s apart are not consecutive, and another dialog starts over', () => {
  const d = desktop();
  d.watch(security, { at: 0 });
  const late = d.watch(security, { at: 151 });
  assert.deepEqual([late.state.phase, late.state.since], ['pending', iso(T0 + 151)]);
  const other = d.watch(notification, { at: 200 });
  assert.deepEqual([other.state.phase, other.state.name, other.state.since], ['pending', 'UserNotificationCenter', iso(T0 + 200)]);
  const open = d.watch(notification, { at: 260 });
  assert.deepEqual([open.state.phase, open.state.since], ['open', iso(T0 + 200)]);
  assert.equal(creates(open).length, 1);
});

test('the source is read once, when the episode opens, not every minute', () => {
  let run = opened({ logOutput: keychainRequest });
  const reads = run.logCalls.length;
  assert.ok(reads > 0);
  for (let i = 0; i < 5; i++) run = run.watch(security);
  assert.equal(run.logCalls.length, reads);
  assert.equal(creates(run).length, 1);
  assert.equal(run.state.source, 'security request from security');
});

test('three consecutive reads without a dialog close the episode; a dialog between them restarts the count', () => {
  let run = clearReads(opened(), 2);
  assert.deepEqual([run.state.phase, run.state.clear], ['open', '2']);
  assert.equal(run.ghCalls.length, 1, 'not closed on two');
  run = run.watch(security);
  assert.deepEqual([run.state.phase, run.state.clear], ['open', '0']);
  assert.match(run.log, /the dialog is back; the count of clear reads restarts/);
  run = clearReads(run, 2);
  assert.equal(run.state.phase, 'open');
  const firstClear = run.state.clear_since;
  run = run.watch(terminal);
  assert.equal(run.stateText, null);
  assert.deepEqual(run.ghCalls.map((call) => call.slice(1, 3)), [['create', '--repo'], ['comment', alertURL], ['close', alertURL]]);
  assert.equal(argValue(run.ghCalls[1], '--body'), `cleared at ${iso(T0 + 60 * 7)}: no dialog on 3 reads in a row since ${firstClear}`);
  assert.match(run.log, /no dialog on 3 reads in a row; the episode of SecurityAgent since .* closes/);
});

test('clear reads more than 150 s apart start the count over', () => {
  const d = desktop();
  d.watch(security, { at: 0 });
  d.watch(security, { at: 60 });
  d.watch(terminal, { at: 120 });
  d.watch(terminal, { at: 180 });
  const late = d.watch(terminal, { at: 400 });
  assert.deepEqual([late.state.phase, late.state.clear, late.state.clear_since], ['open', '1', iso(T0 + 400)]);
});

// 2026-10-20: after a reboot the episode closed before the network was up. Its clear comment and its close failed,
// nothing tried them again, and the open alert held every Mac job (MAWS's ci-gate.sh) until it was closed by hand.
// owing(): an episode open since T0 whose third clear read, at T0 + 240, could not close its alert.
const owing = (options) => clearReads(opened(options), 2).watch(terminal, { ghExit: 1 });

test('an alert whose close fails stays owed and is tried at each read until it goes through; the hold goes at once, and jobs pass', () => {
  const failed = owing();
  const cleared = iso(T0 + 240);
  assert.equal(failed.status, 0, failed.stderr);
  assert.deepEqual([failed.state.phase, failed.state.issue, failed.state.cleared, failed.state.commented], ['closed', alertURL, cleared, '']);
  assert.match(failed.log, /dialog alert clear comment failed or timed out/);
  assert.match(failed.log, /dialog alert close failed or timed out; the alert stays open until a later read closes it/);
  assert.equal(failed.marker, null, 'the hold goes with the dialog, not with its alert');
  assert.match(failed.log, /drain: released the runner: the episode closed/);
  // A job meanwhile is let through and leaves the owed close as it is.
  const job = failed.again(terminal, { at: 250 });
  assert.equal(job.status, 0, job.stderr);
  assert.equal(job.state.phase, 'closed');
  assert.equal(job.ghCalls.length, 4, 'the job hook makes no gh call for it');
  // Each read tries again. One whose comment goes through and whose close does not leaves only the close owed.
  const still = job.watch(terminal, { at: 300, ghExit: 1 });
  assert.deepEqual([still.state.phase, still.ghCalls.length], ['closed', 7]);
  const half = still.watch(terminal, { ghFail: 'close' });
  assert.deepEqual([half.state.phase, half.state.commented], ['closed', iso(T0 + 360)]);
  const done = half.watch(terminal);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stateText, null);
  // A failed close also reads the issue itself (below).
  const tried = [['comment', alertURL], ['close', alertURL], ['repos/SSFSKIM/ci-kit-sandbox/issues/42', '--jq']];
  assert.deepEqual(done.ghCalls.map((call) => call.slice(1, 3)), [['create', '--repo'], ...tried, ...tried, ...tried, ['close', alertURL]]);
  for (const call of done.ghCalls.filter((call) => call[1] === 'comment')) {
    assert.equal(argValue(call, '--body'), `cleared at ${cleared}: no dialog on 3 reads in a row since ${iso(T0 + 120)}`);
  }
  assert.ok(done.log.includes(`frontmost is 터미널: the alert ${alertURL} of the episode of SecurityAgent since ${iso(T0)}, which closed at ${cleared}, is closed`), done.log);
  assert.equal(done.watch(terminal).ghCalls.length, done.ghCalls.length, 'nothing is owed after it');
});

test('a dialog while an alert close is owed: the close is tried first; once it goes through the dialog is a new episode, and while it cannot the episode reopens with the alert still open', () => {
  // GitHub unreachable: the alert can be neither closed nor joined by a second one, so the open one carries the dialog.
  const back = owing().watch(notification, { ghExit: 1 });
  assert.equal(back.status, 0, back.stderr);
  assert.deepEqual([back.state.phase, back.state.issue, back.state.name, back.state.since, back.state.clear, back.state.cleared],
    ['open', alertURL, 'SecurityAgent', iso(T0), '0', '']);
  assert.ok(back.log.includes(`frontmost is UserNotificationCenter: the alert ${alertURL} of the episode of SecurityAgent since ${iso(T0)} is still open; the episode reopens with it`), back.log);
  assert.notEqual(back.marker, null, 'the runner is held again');
  const closed = clearReads(back);
  assert.equal(closed.stateText, null);
  assert.equal(creates(closed).length, 1, 'one alert for both');
  assert.deepEqual(closed.ghCalls.slice(-2).map((call) => call.slice(1, 3)), [['comment', alertURL], ['close', alertURL]]);
  // GitHub back: the old alert closes, and the dialog starts an episode of its own, with its own time and alert.
  const fresh = owing().watch(notification);
  assert.deepEqual([fresh.state.phase, fresh.state.name, fresh.state.since], ['pending', 'UserNotificationCenter', iso(T0 + 300)]);
  assert.deepEqual(fresh.ghCalls.slice(-2).map((call) => call.slice(1, 3)), [['comment', alertURL], ['close', alertURL]]);
  assert.equal(fresh.marker, null);
  const own = fresh.watch(notification);
  assert.equal(own.state.phase, 'open');
  assert.equal(creates(own).length, 2);
  assert.equal(argValue(creates(own)[1], '--title'), `ci-kit alert: mini: UserNotificationCenter since ${minute(T0 + 300)}`);
  // A refused job follows the same rule.
  const reopened = owing().again(notification, { at: 270, ghExit: 1 });
  assert.equal(reopened.status, 1);
  assert.ok(reopened.stderr.includes(`(UserNotificationCenter: source unknown) holds focus on the mini since ${minute(T0)} — dismiss`), reopened.stderr);
  assert.deepEqual([reopened.state.phase, reopened.state.issue, reopened.state.since, creates(reopened).length], ['open', alertURL, iso(T0), 1]);
  const renewed = owing().again(notification, { at: 270 });
  assert.equal(renewed.status, 1);
  assert.ok(renewed.stderr.includes(`holds focus on the mini since ${minute(T0 + 270)} — dismiss`), renewed.stderr);
  assert.deepEqual([renewed.state.phase, renewed.state.since, creates(renewed).length], ['open', iso(T0 + 270), 2]);
  assert.match(argValue(creates(renewed)[1], '--body'), /Opened by: a refused job \(run 123456\)\n/);
});

test('a failed close is settled only by what GitHub says of the issue itself: closed, deleted, or not there in a repository the token sees', () => {
  const issue = ['api', 'repos/SSFSKIM/ci-kit-sandbox/issues/42', '--jq', '.state'];
  const repo = ['api', 'repos/SSFSKIM/ci-kit-sandbox', '--silent'];
  const settled = (run, why) => {
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stateText, null, why);
    assert.ok(run.log.includes(`dialog alert close failed, but GitHub says ${alertURL} is ${why}; nothing is left to close`), run.log);
  };
  const kept = (run, why) => {
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual([run.state.phase, run.state.issue], ['closed', alertURL], why);
    assert.match(run.log, /dialog alert close failed or timed out; the alert stays open until a later read closes it/);
  };
  // Closed: by hand, or by a close whose answer gh did not live to give.
  const closed = owing().watch(terminal, { ghFail: 'close', ghIssue: 'closed' });
  settled(closed, 'closed');
  assert.deepEqual(closed.ghCalls.at(-1), issue);
  kept(owing().watch(terminal, { ghFail: 'close' }), 'open');
  // Deleted: GitHub answers 410 only to a caller that can read the repository.
  settled(owing().watch(terminal, { ghUnresolved: true, ghIssue: '410' }), 'deleted');
  // 404 is not there, or not visible: only a repository the token can read tells them apart. gh says "Could not
  // resolve to an issue" of either, so the close's own error proves nothing.
  const missing = owing().watch(terminal, { ghUnresolved: true, ghIssue: '404' });
  settled(missing, 'not there');
  assert.deepEqual(missing.ghCalls.slice(-2), [issue, repo]);
  const hidden = owing().watch(terminal, { ghUnresolved: true, ghIssue: '404', ghRepo: false });
  kept(hidden, 'a 404 from a repository the token cannot read');
  assert.deepEqual(hidden.ghCalls.at(-1), repo);
  // A read that times out says nothing; a dialog then reopens the episode with the alert.
  const slow = owing().watch(terminal, { ghFail: 'close', ghIssue: 'hang' });
  kept(slow, 'timed out');
  assert.deepEqual(slow.ghSurvivors, []);
  assert.ok(slow.elapsed < 20_000, `the issue read has its deadline (${slow.elapsed} ms)`);
  const reopened = owing().watch(notification, { ghExit: 1 });
  assert.deepEqual([reopened.state.phase, reopened.state.issue, creates(reopened).length], ['open', alertURL, 1]);
  // Settled, a dialog after it is a new episode.
  const fresh = owing().watch(notification, { ghUnresolved: true, ghIssue: '410' });
  assert.deepEqual([fresh.state.phase, fresh.state.name, fresh.state.since], ['pending', 'UserNotificationCenter', iso(T0 + 300)]);
});

test('a state file the version before wrote still loads: its episode closes on the clear reads it has left, and a failed close is kept', () => {
  const d = desktop();
  mkdirSync(join(d.dir, 'Library/Logs/ci-kit'), { recursive: true });
  writeFileSync(join(d.dir, 'Library/Logs/ci-kit/dialog-alert.state'),
    `phase=open\nname=loginwindow\nsince=${iso(T0 - 600)}\nat=${T0}\nsource=source unknown\nissue=${alertURL}\nclear=2\nclear_since=${iso(T0 - 60)}\n`);
  const failed = d.watch(terminal, { at: 60, ghExit: 1 });
  assert.deepEqual([failed.state.phase, failed.state.name, failed.state.since, failed.state.issue, failed.state.cleared],
    ['closed', 'loginwindow', iso(T0 - 600), alertURL, iso(T0 + 60)]);
  const done = d.watch(terminal);
  assert.equal(done.stateText, null);
  const comment = done.ghCalls.filter((call) => call[1] === 'comment').at(-1);
  assert.equal(argValue(comment, '--body'), `cleared at ${iso(T0 + 60)}: no dialog on 3 reads in a row since ${iso(T0 - 60)}`);
});

test('an unreadable frontmost app changes nothing', () => {
  const d = desktop({ status: 3 });
  const run = d.watch('', { at: 0 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stateText, null);
  assert.match(run.log, /dialog-watch .*could not read the frontmost app; the episode is unchanged/);
});

test('the job hook and the watcher share one episode: one issue, one first-seen time, from either side', () => {
  // The watcher's first read, then a job: the job opens the episode at once, at the watcher's time.
  const d = desktop({ runner: 'busy' });
  d.watch(security, { at: 0 });
  const job = d.hook(security, { at: 20 });
  assert.equal(job.status, 1);
  assert.ok(job.stderr.includes(`holds focus on the mini since ${minute(T0)} — dismiss it there and rerun`), job.stderr);
  assert.deepEqual([job.state.phase, job.state.since], ['open', iso(T0)]);
  assert.match(argValue(creates(job)[0], '--body'), /Opened by: a refused job \(run 123456\)\n/);
  const watched = d.watch(security, { at: 60 });
  assert.equal(creates(watched).length, 1, 'the watcher adds no second issue');
  // A job first: the watcher follows the hook's episode and closes it.
  const first = desktop();
  const refused = first.hook(security, { at: 0 });
  assert.equal(creates(refused).length, 1);
  const closed = clearReads(first.watch(security, { at: 30 }));
  assert.equal(closed.stateText, null);
  assert.deepEqual(closed.ghCalls.map((call) => call[1]), ['create', 'comment', 'close']);
});

test("a job's clear read drops the watcher's pending read, and its dialog read restarts the clear count", () => {
  const d = desktop();
  d.watch(security, { at: 0 });
  const passed = d.hook(terminal, { at: 20 });
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(passed.stateText, null);
  assert.deepEqual([d.watch(security, { at: 60 }).state.phase], ['pending'], 'not consecutive with the read before the job');
  const open = d.watch(security, { at: 120 });
  assert.equal(open.state.phase, 'open');
  const twoClear = clearReads(open, 2);
  assert.equal(twoClear.state.clear, '2');
  const refused = twoClear.again(security, { at: 60 * 4 + 10 });
  assert.equal(refused.status, 1);
  assert.ok(refused.stderr.includes(`since ${minute(T0 + 60)}`));
  assert.equal(refused.state.clear, '0');
  assert.equal(refused.logCalls.length, open.logCalls.length, "the job reuses the episode's source");
  assert.equal(clearReads(refused, 2).state.phase, 'open');
});

test('the watcher skips its read while the job hook holds the episode', () => {
  const d = desktop();
  const release = d.holdLock();
  try {
    const run = d.watch(security, { at: 0 });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stateText, null);
    assert.match(run.log, /the job hook holds the dialog state; this read is skipped/);
  } finally {
    release();
  }
});

test('another dialog during an open episode keeps the episode and reads no second source', () => {
  const d = desktop({ logOutput: keychainRequest });
  const first = d.hook(security, { at: 0 });
  const reads = first.logCalls.length;
  let run = first;
  for (let i = 0; i < 3; i++) run = run.again(notification);
  assert.equal(run.logCalls.length, reads, 'attribution runs once per episode');
  assert.equal(creates(run).length, 1);
  assert.ok(run.stderr.includes(`(UserNotificationCenter: source unknown) holds focus on the mini since ${minute(T0)}`), run.stderr);
  assert.equal(run.again(security).stderr.includes('(SecurityAgent: security request from security)'), true);
});

test('a state file from before the watcher, the issue URL alone, is adopted as the open episode and closed in turn', () => {
  const legacy = (d) => {
    mkdirSync(join(d.dir, 'Library/Logs/ci-kit'), { recursive: true });
    writeFileSync(join(d.dir, 'Library/Logs/ci-kit/dialog-alert.state'), `${alertURL}\n`);
    return d;
  };
  const d = legacy(desktop());
  const still = d.watch(security, { at: 0 });
  assert.equal(creates(still).length, 0, 'no second issue for the same episode');
  assert.deepEqual([still.state.phase, still.state.issue, still.state.name], ['open', alertURL, 'SecurityAgent']);
  assert.match(still.state.since, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, 'first seen when the old hook wrote it');
  const closed = clearReads(still);
  assert.equal(closed.stateText, null);
  assert.deepEqual(closed.ghCalls.map((call) => call.slice(1, 3)), [['comment', alertURL], ['close', alertURL]]);
  const job = legacy(desktop()).hook(security, { at: 0 });
  assert.equal(job.status, 1);
  assert.equal(creates(job).length, 0);
  assert.match(job.stderr, /since \d{4}-\d\d-\d\dT\d\d:\d\dZ — dismiss it there and rerun$/m);
  const cleared = legacy(desktop()).watch(terminal, { at: 0 });
  assert.equal(cleared.state.phase, 'open', 'a clear read counts towards closing it, it does not drop it');
});

// MAWS's pre-check reads open alerts with this pattern; an older alert of another kind must never match it.
const contract = /^ci-kit alert: ([a-z0-9-]+): (\S+) since (\S+)/;
const dialogs = [
  ['UserNotificationCenter', 'com.apple.UserNotificationCenter'],
  ['CoreServicesUIAgent', 'com.apple.coreservices.uiagent'],
  ['SecurityAgent', 'com.apple.SecurityAgent'],
  ['loginwindow', 'com.apple.loginwindow'],
];

test('the alert title is the contract: the machine, the canonical dialog name whatever the display language, the minute', () => {
  for (const [canonical, bundle] of dialogs) {
    // A localized display name, with spaces, still yields the canonical token.
    const d = desktop({ env: { CI_KIT_MACHINE: 'rental-2' } });
    const job = d.hook(asnShape(`시스템 ${canonical} 대화 상자`, bundle), { at: 0 });
    assert.equal(job.status, 1);
    const title = argValue(creates(job)[0], '--title');
    assert.equal(title, `ci-kit alert: rental-2: ${canonical} since ${minute(T0)}`);
    const [, machine, dialog, since] = title.match(contract);
    assert.deepEqual([machine, dialog, since], ['rental-2', canonical, minute(T0)]);
    assert.match(since, /^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/);
    assert.deepEqual(job.stderr.split('\n').filter(Boolean), [
      `ci-kit: a system dialog (${canonical}: source unknown) holds focus on the rental-2 since ${minute(T0)} — dismiss it there and rerun`,
    ]);
    assert.match(job.stderr.trim(), /^ci-kit: .*rerun$/, "MAWS's ci-gate.sh tells a refused job by this shape");
  }
  const sourced = opened({ logOutput: keychainRequest });
  const title = argValue(creates(sourced)[0], '--title');
  assert.equal(title, `ci-kit alert: mini: SecurityAgent since ${minute(T0)} (security request from security)`);
  assert.deepEqual(title.match(contract).slice(1), ['mini', 'SecurityAgent', minute(T0)]);
  for (const older of [
    'ci-kit alert: system dialog on the mini (loginwindow: source unknown)',
    'ci-kit alert: pool hours on 2026-10-17 above 8',
    'ci-kit alert: pool server 123 up more than 12 h',
    'ci-kit alert: pool server 123 deleted, heartbeat stale',
    'ci-kit alert: pool server 123 is a smaller cpx31 (core limit)',
    'ci-kit alert: bake builder 77 left behind',
    'ci-kit alert: the bake could not create its builder',
    'ci-kit alert: SSFSKIM/MAWS has no available placement',
    'ci-kit alert: GCE VM ci-kit-gce-0a1b2c3d4e outlived its run limit',
  ]) assert.doesNotMatch(older, contract);
});

test('an app that only shares a name or a bundle prefix is not a dialog', () => {
  for (const front of [asnShape('loginwindowhelper', 'com.apple.loginwindowhelper'), asnShape('Security Agent', 'com.example.SecurityAgent')]) {
    const run = desktop().watch(front);
    assert.equal(run.stateText, null);
  }
});

// The drain. The marker holds the runner (runner-hold.sh waits on it); SIGTERM stops an idle one.
const marker = (run) => join(run.desktop.dir, 'Library/Logs/ci-kit/runner-drained');
const kill = `kill SIGTERM gui/${uid}/${runnerAgent}`;

const quietSchedule = (d, text) => {
  const state = join(d.dir, '.local/state');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'ci-quiet'), text);
};

test('a daily quiet window drains all instances without an episode or alert, and releases at its end', () => {
  const d = desktop();
  d.instance(2, 'idle Runner_20261021-100000-utc.log 4096');
  d.instance(3, 'busy');
  quietSchedule(d, '05:13Z 05:16Z coordinator market-open update\n');
  assert.equal(d.watch(terminal, { at: 25 }).marker, null, 'before the start');
  const run = d.watch(terminal, { at: 26 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.marker, /quiet window 05:13Z 05:16Z coordinator market-open update/);
  assert.match(run.log, /drain: .*quiet window 05:13Z 05:16Z coordinator market-open update/);
  assert.deepEqual(run.launchctl, [kill, `${kill}-2`]);
  assert.deepEqual(run.python.map((call) => call.split('/').at(-1)), ['actions-runner-maws', 'actions-runner-maws-2', 'actions-runner-maws-3', 'actions-runner-maws', 'actions-runner-maws-2']);
  assert.match(run.log, /shared runner 3 stops when it ends/);
  assert.equal(run.stateText, null);
  assert.deepEqual(run.ghCalls, [], 'a scheduled hold opens no issue');
  const released = d.watch(terminal, { at: 206 });
  assert.equal(released.marker, null, 'the end minute is excluded');
  assert.match(released.log, /drain: released/);
  assert.deepEqual(released.ghCalls, []);
});

test('a dated operator drain holds only its span, including across midnight, and leaves expired lines alone', () => {
  const d = desktop({ now: '2026-10-29T23:54:00Z' });
  const declaration = '2026-10-29T23:55Z 2026-10-30T00:05Z coordinator packaged-app build\n';
  quietSchedule(d, declaration);
  assert.equal(d.watch(terminal, { at: 59 }).marker, null, 'a future one-off does not hold');
  const active = d.watch(terminal, { at: 60 });
  assert.match(active.marker, /quiet window 2026-10-29T23:55Z 2026-10-30T00:05Z coordinator packaged-app build/);
  assert.deepEqual(active.launchctl, [kill]);
  assert.match(d.watch(terminal, { at: 6 * 60 }).marker, /packaged-app build/);
  const expired = d.watch(terminal, { at: 11 * 60 });
  assert.equal(expired.marker, null, 'the end is excluded');
  assert.equal(d.watch(terminal, { at: 86460 }).marker, null, 'it does not recur tomorrow');
  assert.deepEqual(expired.ghCalls, []);
  assert.equal(readFileSync(join(d.dir, '.local/state/ci-quiet'), 'utf8'), declaration, 'the operator owns the file');
});

test('dated quiet windows validate calendar dates and ordering, and coexist with daily holds', () => {
  const d = desktop({ now: '2028-02-29T05:12:34Z' });
  const bad = [
    '2027-02-29T05:00Z 2028-03-01T06:00Z non-leap February',
    '2028-02-30T05:00Z 2028-03-01T06:00Z nonexistent day',
    '2028-02-29T05:00Z 2028-02-29T05:00Z empty span',
    '2028-02-29T06:00Z 2028-02-29T05:00Z reversed span',
    '2028-02-29T05:00Z 06:00Z mixed forms',
    '2028-02-29T05:00Z 2028-02-29T24:00Z invalid hour',
  ];
  quietSchedule(d, `${bad.join('\n')}\n`);
  const invalid = d.watch(terminal);
  assert.equal(invalid.marker, null);
  assert.equal(invalid.log.match(/quiet window: ignored malformed line/g)?.length, bad.length);
  quietSchedule(d, '05:00Z 05:20Z daily owner\n2028-02-29T05:00Z 2028-03-01T06:00Z leap-day owner\n');
  const both = d.watch(terminal);
  assert.match(both.marker, /daily owner.*leap-day owner/);
  assert.match(d.watch(terminal, { at: 446 }).marker, /leap-day owner/);
  assert.equal(d.watch(terminal, { at: 86400 + 2846 }).marker, null);
});

test('quiet windows wrap midnight, overlap, and recur daily', () => {
  const d = desktop({ now: '2026-10-17T23:29:00Z' });
  quietSchedule(d, '23:30Z 00:20Z night coordinator\n00:10Z 00:30Z morning coordinator');
  assert.equal(d.watch(terminal, { at: 0 }).marker, null);
  assert.match(d.watch(terminal, { at: 60 }).marker, /night coordinator/);
  assert.match(d.watch(terminal, { at: 31 * 60 }).marker, /night coordinator/);
  const both = d.watch(terminal, { at: 41 * 60 });
  assert.match(both.marker, /night coordinator.*morning coordinator/);
  const later = d.watch(terminal, { at: 51 * 60 });
  assert.doesNotMatch(later.marker, /night coordinator/);
  assert.match(later.marker, /morning coordinator/);
  assert.equal(d.watch(terminal, { at: 61 * 60 }).marker, null);
  assert.match(d.watch(terminal, { at: 86460 }).marker, /night coordinator/);
});

test('a dialog closing during a quiet window and a window ending during a dialog retain the other hold', () => {
  const d = desktop();
  quietSchedule(d, '05:12Z 05:20Z coordinator update\n');
  d.watch(security, { at: 0 });
  const open = d.watch(security, { at: 60 });
  const closed = clearReads(open);
  assert.equal(closed.stateText, null);
  assert.match(closed.marker, /coordinator update/);
  assert.equal(creates(closed).length, 1, 'only the dialog alerts');
  assert.equal(d.watch(terminal, { at: 446 }).marker, null);

  const other = desktop();
  quietSchedule(other, '05:12Z 05:14Z coordinator update\n');
  other.watch(security, { at: 0 });
  other.watch(security, { at: 60 });
  const ended = other.watch(security, { at: 86 });
  assert.match(ended.marker, /SecurityAgent/);
  assert.doesNotMatch(ended.marker, /coordinator update/);
  assert.equal(clearReads(ended).marker, null);
});

test('malformed quiet declarations hold nothing and each is logged once across watcher runs', () => {
  const d = desktop();
  const bad = ['25:00Z 05:30Z bad hour', '05:00Z 05:60Z bad minute', '05:12Z 05:12Z empty window', '5:00Z 06:00Z short hour', '05:00Z 06:00Z', 'not a schedule'];
  quietSchedule(d, `# daily UTC\n\n${bad.join('\n')}\n`);
  let run;
  for (let i = 0; i < 3; i++) run = d.watch(terminal);
  assert.equal(run.marker, null);
  assert.deepEqual(run.launchctl, []);
  assert.deepEqual(run.ghCalls, []);
  assert.equal(run.log.match(/quiet window: ignored malformed line/g)?.length, bad.length);
  for (const line of bad) assert.ok(run.log.includes(line), line);
  quietSchedule(d, `${bad.join('\n')}\n05:00Z 06:00Z valid neighbour\n`);
  run = d.watch(terminal);
  assert.match(run.marker, /valid neighbour/);
  assert.equal(run.log.match(/quiet window: ignored malformed line/g)?.length, bad.length);
});

test('a quiet line drains the host only when its lanes take the host; a bad lanes token is malformed', () => {
  for (const token of ['lanes=host ', 'lanes=host,vm ', '']) {
    const d = desktop();
    quietSchedule(d, `05:00Z 06:00Z ${token}gui sitting\n`);
    const run = d.watch(terminal);
    assert.match(run.marker, new RegExp(`^held at \\S+: quiet window 05:00Z 06:00Z ${token}gui sitting$`, 'm'), token);
    assert.deepEqual(run.launchctl, [kill], token);
  }
  const d = desktop();
  const bad = ['05:00Z 06:00Z lanes=guest gui sitting', '05:00Z 06:00Z lanes=host'];
  quietSchedule(d, `05:00Z 06:00Z lanes=vm bench\n${bad.join('\n')}\n`);
  const run = d.watch(terminal);
  assert.equal(run.marker, null, 'a VM-only window and malformed lines leave the host running');
  assert.deepEqual(run.launchctl, []);
  assert.equal(run.log.match(/quiet window: ignored malformed line/g)?.length, bad.length);
  for (const line of bad) assert.ok(run.log.includes(line), line);
});

test('a quiet window drains even without a desktop read, and removing its declaration releases', () => {
  const d = desktop({ status: 3 });
  quietSchedule(d, '05:00Z 06:00Z coordinator update\n');
  assert.match(d.watch('').marker, /coordinator update/);
  quietSchedule(d, '');
  assert.equal(d.watch('').marker, null);
});

test('a drop-in drains without the quiet file, named by its file; its malformed lines are logged with its path', () => {
  const d = desktop();
  const dir = join(d.dir, '.local/state/ci-quiet.d');
  mkdirSync(dir, { recursive: true });
  assert.equal(d.watch(terminal).marker, null, 'an empty directory holds nothing');
  writeFileSync(join(dir, '.sched.tmp'), '05:00Z 06:00Z another scheduler\n');
  assert.equal(d.watch(terminal).marker, null, 'a write not yet renamed into place holds nothing');
  renameSync(join(dir, '.sched.tmp'), join(dir, 'sched'));
  writeFileSync(join(dir, 'other'), 'broken\n');
  const run = d.watch(terminal);
  assert.match(run.marker, /^held at \S+: quiet window ci-quiet\.d\/sched: 05:00Z 06:00Z another scheduler$/m);
  assert.deepEqual(run.launchctl, [kill]);
  assert.ok(run.log.includes(`quiet window: ignored malformed line in ${dir}/other: broken\n`), run.log);
  rmSync(join(dir, 'sched'));
  assert.equal(d.watch(terminal).marker, null, 'removing the drop-in releases');
});

test('while an episode is open the runner is held, an idle runner is stopped, and both are logged', () => {
  const d = desktop();
  const pending = d.watch(security, { at: 0 });
  assert.equal(pending.marker, null, 'a single read holds nothing');
  assert.deepEqual(pending.python, []);
  const run = d.watch(security, { at: 60 });
  assert.equal(run.marker, `held at ${iso(T0 + 60)}: SecurityAgent since ${iso(T0)}\n`);
  assert.deepEqual(run.launchctl, [kill], 'never load, unload, enable or disable');
  assert.equal(run.runner, 'stopped');
  assert.deepEqual(run.python, Array(2).fill(`-I ${hooks}runner-state.py ${d.dir}/actions-runner-maws`), 'idle, confirmed by a second read');
  assert.match(run.log, new RegExp(`dialog-watch .*drain: holding the runner while SecurityAgent is up \\(since ${iso(T0)}\\)`));
  assert.match(run.log, /drain: stopped the runner \(no job running or offered on two reads 0 s apart\); it waits for the drain to release/);
  const later = run.watch(security);
  assert.deepEqual(later.launchctl, [kill], 'a stopped runner is not signalled again');
});

test('a running job, or a runner state that cannot be read, is left running', () => {
  for (const [runner, why] of [['busy', /a job is running \(busy 4242\); the runner stops when it ends/], ['fail', /could not tell whether a job is running: failed \(2\)/], ['garbage', /could not tell whether a job is running: failed \(1\)/], ['hang', /could not tell whether a job is running: failed \(124\)/]]) {
    const run = opened({ runner });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.launchctl, [], runner);
    assert.notEqual(run.marker, null, 'still held: the runner waits once it stops');
    assert.match(run.log, why);
    assert.deepEqual(run.ghSurvivors, []);
    if (runner === 'hang') assert.ok(run.elapsed < 25_000, `the runner-state read has a deadline (${run.elapsed} ms)`);
  }
  // When the job ends, the next read stops the runner.
  const d = desktop({ runner: 'busy' });
  d.watch(security, { at: 0 });
  d.watch(security, { at: 60 });
  d.runner('idle');
  const idle = d.watch(security, { at: 120 });
  assert.deepEqual([idle.launchctl, idle.runner], [[kill], 'stopped']);
});

test('an idle read stops the runner only when a second read the gap later matches it; a job assigned between waits a tick', () => {
  // 2026-10-18T09:59:18Z: the drain read idle in the second the mini was given a job, and stopped it; the job stayed in
  // progress on an offline runner. A job just given has no worker for its first seconds, but the listener logs it.
  const idle = 'idle Runner_20261018-071539-utc.log 812345';
  const d = desktop({ runner: `${idle}\nbusy` });
  d.watch(security, { at: 0 });
  const raced = d.watch(security, { at: 60 });
  assert.equal(raced.status, 0, raced.stderr);
  assert.deepEqual(raced.launchctl, [], 'no stop that tick');
  assert.equal(raced.python.length, 2);
  assert.ok(raced.log.includes(`drain: two reads 0 s apart differ (${idle}, then busy 4242): a job may be on its way; the runner stops at a later read`), raced.log);
  // No worker yet, but the listener logged between the reads: a job it is acquiring.
  d.runner(`${idle}\nidle Runner_20261018-071539-utc.log 813020`);
  const given = d.watch(security, { at: 120 });
  assert.deepEqual(given.launchctl, []);
  assert.ok(given.log.includes('then idle Runner_20261018-071539-utc.log 813020): a job may be on its way'), given.log);
  // A second read that fails confirms nothing either.
  d.runner(`${idle}\nfail`);
  assert.deepEqual(d.watch(security, { at: 180 }).launchctl, []);
  // Two matching reads, the gap apart, stop it.
  d.runner(idle);
  const confirmed = d.watch(security, { at: 240, extraEnv: { CI_KIT_IDLE_GAP: '1' } });
  assert.deepEqual([confirmed.launchctl, confirmed.runner], [[kill], 'stopped']);
  assert.ok(confirmed.elapsed >= 1000, `the second read waits the gap (${confirmed.elapsed} ms)`);
  assert.match(confirmed.log, /drain: stopped the runner \(no job running or offered on two reads 1 s apart\)/);
});

test('a dialog holds every instance: each idle one is stopped on two matching reads, a busy one is left to its job\'s end', () => {
  const d = desktop();
  d.instance(2, 'idle Runner_20261021-100000-utc.log 4096');
  d.instance(3, 'busy');
  d.watch(security, { at: 0 });
  const run = d.watch(security, { at: 60 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.launchctl, [kill, `${kill}-2`]);
  assert.match(run.log, /drain: stopped the runner \(no job running or offered on two reads 0 s apart\)/);
  assert.match(run.log, /drain: stopped shared runner 2 \(no job running or offered on two reads 0 s apart\); it waits for the drain to release/);
  assert.match(run.log, /drain: a job is running on shared runner 3 \(busy 4242\); shared runner 3 stops when it ends/);
  assert.deepEqual(run.python.map((call) => call.split('/').at(-1)), ['actions-runner-maws', 'actions-runner-maws-2', 'actions-runner-maws-3', 'actions-runner-maws', 'actions-runner-maws-2']);
  // When its job ends, the next read stops it.
  writeFileSync(join(d.dir, 'runner-actions-runner-maws-3'), 'idle Runner_20261021-100000-utc.log 512');
  assert.deepEqual(d.watch(security, { at: 120 }).launchctl, [kill, `${kill}-2`, `${kill}-3`]);
});

test('the hold is released only after the third clear read', () => {
  let run = clearReads(opened(), 2);
  assert.notEqual(run.marker, null, 'still held on two clear reads');
  run = run.watch(terminal);
  assert.equal(run.stateText, null);
  assert.equal(run.marker, null);
  assert.match(run.log, /drain: released the runner: the episode closed/);
  assert.deepEqual(run.launchctl, [kill], 'the wrapper starts the runner; the watcher calls nothing');
  // A single dialog read after that holds nothing.
  const pending = run.watch(security);
  assert.equal(pending.state.phase, 'pending');
  assert.equal(pending.marker, null);
});

test('a hold that could not be released stays until no episode is pending or open', () => {
  const d = desktop({ runner: 'stopped' });
  mkdirSync(join(d.dir, 'Library/Logs/ci-kit'), { recursive: true });
  // A marker left from before, with a dialog pending: kept; with nothing pending: released.
  const held = d.watch(security, { at: 0 });
  writeFileSync(marker(held), 'held at …\n');
  const kept = d.watch(security, { at: 400 });
  assert.deepEqual([kept.state.phase, kept.marker === null], ['pending', false], 'kept while a dialog is pending');
  const released = d.watch(terminal, { at: 460 });
  assert.equal(released.stateText, null);
  assert.equal(released.marker, null);
});

test('a release happens under the episode lock: an episode a job hook publishes meanwhile keeps its hold', () => {
  const d = desktop();
  const logs = join(d.dir, 'Library/Logs/ci-kit');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'runner-drained'), 'held at 2026-10-17T05:10:00Z: SecurityAgent since 2026-10-17T05:09:00Z\n');
  // A job hook holds the lock, about to publish an episode: the state the watcher could read still has none.
  const release = d.holdLock();
  try {
    const raced = d.watch(terminal, { at: 0 });
    assert.notEqual(raced.marker, null, 'no release while the hook holds the lock');
    assert.match(raced.log, /the job hook holds the dialog state; this read is skipped/);
    writeFileSync(join(logs, 'dialog-alert.state'),
      `phase=open\nname=SecurityAgent\nsince=${iso(T0)}\nat=${T0}\nsource=source unknown\nissue=${alertURL}\nclear=0\nclear_since=\n`);
  } finally {
    release();
  }
  const next = d.watch(security, { at: 60 });
  assert.deepEqual([next.state.phase, next.marker === null], ['open', false], "the new episode's hold stands");
  assert.deepEqual(next.launchctl, [kill]);
  assert.equal(creates(next).length, 0, "the hook's episode, not a second one");
});

test('the SIGTERM has a deadline, and a failed one is retried at the next read', () => {
  const d = desktop();
  d.watch(security, { at: 0 });
  const run = d.watch(security, { at: 60, extraEnv: { FAKE_LAUNCHCTL_HANG: 'kill' } });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.elapsed < 25_000, `launchctl kill is cut off (${run.elapsed} ms)`);
  assert.deepEqual(run.ghSurvivors, []);
  assert.match(run.log, /drain: SIGTERM to .* failed or timed out; retrying at the next read/);
  const retried = d.watch(security, { at: 120 });
  assert.equal(retried.runner, 'stopped');
});

test('a hung frontmost read, log query or gh call is cut off and the run still ends', () => {
  const front = desktop().watch(terminal, { extraEnv: { FAKE_FRONT_HANG: '1' } });
  assert.equal(front.status, 0, front.stderr);
  assert.ok(front.elapsed < 20_000, `both lsappinfo calls have 5 s deadlines (${front.elapsed} ms)`);
  assert.deepEqual(front.ghSurvivors, []);
  assert.match(front.log, /could not read the frontmost app/);
  const slow = desktop({ logHang: true, ghHang: true });
  slow.watch(security, { at: 0 });
  const open = slow.watch(security, { at: 60 });
  assert.equal(open.status, 0, open.stderr);
  assert.ok(open.elapsed < 35_000, `attribution and gh are cut off (${open.elapsed} ms)`);
  assert.deepEqual(open.ghSurvivors, []);
  assert.deepEqual([open.state.phase, open.state.source, open.state.issue], ['open', 'source unknown', '']);
  assert.match(open.log, /dialog alert issue creation failed or timed out; episode remembered/);
  assert.equal(creates(slow.watch(security)).length, 1, 'a failed creation is not retried');
});

// The runner's program and runner-state.py, against real processes.
const hold = join(hooks, 'runner-hold.sh');

test('runner-hold.sh waits while the marker exists, after a reboot as after a stop, and starts the runner once it is gone', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ci-kit-hold-'));
  const runner = join(home, 'actions-runner-maws');
  mkdirSync(runner, { recursive: true });
  mkdirSync(join(home, 'Library/Logs/ci-kit'), { recursive: true });
  const markerFile = join(home, 'Library/Logs/ci-kit/runner-drained');
  writeFileSync(markerFile, 'held at 2026-10-17T05:13:34Z: SecurityAgent since 2026-10-17T05:12:34Z\n');
  writeFileSync(join(runner, 'runsvc.sh'), `#!/bin/bash\necho "runsvc $PWD" > '${join(home, 'started')}'\n`);
  chmodSync(join(runner, 'runsvc.sh'), 0o755);
  const child = spawn('/bin/bash', [hold], { cwd: runner, env: { HOME: home, PATH: '/usr/bin:/bin', CI_KIT_HOLD_POLL: '0.2' } });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  try {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(existsSync(join(home, 'started')), false, 'held: runsvc.sh does not start');
    assert.match(output, /runner-hold: held by the dialog watcher \(held at .*SecurityAgent.*\); waiting/);
    unlinkSync(markerFile);
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
    assert.equal(readFileSync(join(home, 'started'), 'utf8'), `runsvc ${realpathSync(runner)}\n`);
    assert.match(output, /runner-hold: released; starting the runner/);
  } finally {
    child.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
  }
  // Without a marker, or without its directory, it starts at once, and says nothing.
  const free = mkdtempSync(join(tmpdir(), 'ci-kit-hold-'));
  writeFileSync(join(free, 'runsvc.sh'), '#!/bin/bash\necho runsvc\n');
  chmodSync(join(free, 'runsvc.sh'), 0o755);
  const started = spawnSync('/bin/bash', [hold], { cwd: free, env: { HOME: free, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(started.stdout, 'runsvc\n');
  rmSync(free, { recursive: true, force: true });
});

test('runner-hold.sh holds while the marker cannot be looked up, says why, and starts only once the marker is absent', { skip: process.getuid?.() === 0 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'ci-kit-hold-'));
  const logs = join(home, 'Library/Logs/ci-kit');
  mkdirSync(logs, { recursive: true });
  const markerFile = join(logs, 'runner-drained');
  writeFileSync(markerFile, 'held at 2026-10-17T05:13:34Z: SecurityAgent since 2026-10-17T05:12:34Z\n');
  writeFileSync(join(home, 'runsvc.sh'), `#!/bin/bash\necho runsvc > '${join(home, 'started')}'\n`);
  chmodSync(join(home, 'runsvc.sh'), 0o755);
  chmodSync(logs, 0o600); // not searchable: the marker is there, and cannot be looked up
  const child = spawn('/bin/bash', [hold], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin', CI_KIT_HOLD_POLL: '0.1' } });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  const until = async (pattern) => {
    for (let waited = 0; !pattern.test(output); waited += 50) {
      assert.ok(waited < 10_000, `waiting for ${pattern}: ${output}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  try {
    await until(/cannot tell whether the dialog watcher holds it \(.*runner-drained: Permission denied\), so held as if it does; waiting/);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(existsSync(join(home, 'started')), false, 'held: runsvc.sh does not start');
    chmodSync(logs, 0o700);
    await until(/runner-hold: held by the dialog watcher \(held at .*\); waiting/);
    assert.equal(existsSync(join(home, 'started')), false);
    unlinkSync(markerFile);
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
    assert.equal(readFileSync(join(home, 'started'), 'utf8'), 'runsvc\n');
    assert.equal(output.match(/; waiting$/gm).length, 2, 'each reason is logged once');
  } finally {
    child.kill('SIGKILL');
    chmodSync(logs, 0o700);
    rmSync(home, { recursive: true, force: true });
  }
});

test('runner-state.py reads the kernel\'s executable paths: decoys never count, and an unreadable worker is busy', macOnly, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ci-kit-runner-')));
  const runner = join(dir, 'actions-runner-maws');
  const bin = join(runner, 'bin');
  mkdirSync(bin, { recursive: true });
  // Node copies of our own at the worker's and the listener's paths (a clone: instant on APFS).
  const copy = (path) => { mkdirSync(dirname(path), { recursive: true }); copyFileSync(process.execPath, path, constants.COPYFILE_FICLONE); return path; };
  const worker = copy(join(bin, 'Runner.Worker'));
  const listener = copy(join(bin, 'Runner.Listener'));
  const sleeping = ['-e', 'setTimeout(() => {}, 30_000)'];
  const children = [];
  const start = async (file, args = sleeping, options = {}) => {
    const child = spawn(file, args, options);
    children.push(child);
    await once(child, 'spawn');
    return child;
  };
  // A process that says it runs has exec'd: a read cannot see its parent's image instead.
  const running = async (file) => {
    const child = await start(file, ['-e', "console.log('running'); setTimeout(() => {}, 30_000)"]);
    await once(child.stdout, 'data');
    return child;
  };
  const read = (path = runner) => spawnSync('python3', ['-I', join(hooks, 'runner-state.py'), path], { encoding: 'utf8' });
  try {
    // A command line, argv[0] or working directory naming the worker is not the worker.
    await start(process.execPath, [...sleeping, worker]);
    await start(process.execPath, sleeping, { argv0: worker });
    await start(process.execPath, sleeping, { cwd: bin });
    assert.deepEqual([read().stdout, read().status], ['stopped\n', 0]);
    await running(listener);
    // Idle carries the listener's newest diag log and its length; a listener without one is not read as idle.
    assert.deepEqual([read().stdout, read().status], ['', 2]);
    const diag = join(runner, '_diag');
    mkdirSync(diag);
    writeFileSync(join(diag, 'Runner_20261017-221759-utc.log'), 'an older listener\n');
    writeFileSync(join(diag, 'Worker_20261018-095502-utc.log'), 'a job\'s worker\n');
    const newest = join(diag, 'Runner_20261018-071539-utc.log');
    writeFileSync(newest, '[2026-10-18 09:58:58Z INFO Runner] Listening for Jobs\n');
    const quiet = `idle Runner_20261018-071539-utc.log ${statSync(newest).size}\n`;
    assert.equal(read().stdout, quiet);
    assert.equal(read().stdout, quiet, 'a listener that logs nothing reads the same');
    appendFileSync(newest, "[2026-10-18 09:58:58Z INFO BrokerMessageListener] Acknowledging runner request '500ef975'.\n");
    const given = `idle Runner_20261018-071539-utc.log ${statSync(newest).size}\n`;
    assert.notEqual(given, quiet);
    assert.equal(read().stdout, given, 'a job given to the listener changes the line');
    const job = await running(worker);
    assert.equal(read().stdout, `busy ${job.pid}\n`);
    // --wait sees the worker's exit as it happens.
    const waiting = spawn('python3', ['-I', join(hooks, 'runner-state.py'), runner, '--wait', String(job.pid)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let waited = '';
    waiting.stdout.on('data', (chunk) => { waited += chunk; });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(waiting.exitCode, null, 'it waits while the worker runs');
    const jobExit = once(job, 'exit');
    const waitEnd = once(waiting, 'close');
    job.kill('SIGKILL');
    const killed = Date.now();
    await waitEnd;
    assert.deepEqual([waited, waiting.exitCode], ['exited\n', 0]);
    assert.ok(Date.now() - killed < 2000, `seen at once (${Date.now() - killed} ms)`);
    await jobExit;
    assert.equal(read().stdout, given);
    const wait = (pid) => spawnSync('python3', ['-I', join(hooks, 'runner-state.py'), runner, '--wait', String(pid)], { encoding: 'utf8', timeout: 10_000 }).stdout;
    assert.equal(wait(job.pid), 'gone\n');
    assert.equal(wait(children[0].pid), 'not-worker\n', 'a process naming the worker is not it');
    // A runner that updated itself: bin is a symlink to bin.<version>, and the kernel reports the resolved path.
    const updated = join(dir, 'updated');
    const versioned = join(updated, 'bin.2.339.0');
    copy(join(versioned, 'Runner.Worker'));
    symlinkSync(versioned, join(updated, 'bin'));
    const updatedJob = await running(join(updated, 'bin', 'Runner.Worker'));
    assert.equal(read(updated).stdout, `busy ${updatedJob.pid}\n`);
    // A worker whose file is gone (its path unreadable) still counts, by the name the kernel keeps; another such
    // process does not.
    const gone = await running(copy(join(dir, 'elsewhere/Runner.Worker')));
    const other = await running(copy(join(dir, 'elsewhere/other-tool')));
    unlinkSync(join(dir, 'elsewhere/Runner.Worker'));
    unlinkSync(join(dir, 'elsewhere/other-tool'));
    assert.equal(read().stdout, `busy ${gone.pid}\n`, `${other.pid} is not a worker`);
  } finally {
    for (const child of children) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runner-state.py --workers: every job worker of any runner by the kernel\'s executable path, whatever its command line', macOnly, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ci-kit workers ')));
  const copy = (path) => { mkdirSync(dirname(path), { recursive: true }); copyFileSync(process.execPath, path, constants.COPYFILE_FICLONE); return path; };
  const children = [];
  const running = async (file, options = {}) => {
    const child = spawn(file, ['-e', "console.log('running'); setTimeout(() => {}, 30_000)"], { stdio: ['ignore', 'pipe', 'ignore'], ...options });
    children.push(child);
    await once(child.stdout, 'data');
    return child.pid;
  };
  try {
    // Workers: under a path with spaces (ps prints it unquoted), and a runner that updated itself (bin.<version>).
    const spaced = await running(copy(join(dir, 'actions runner/bin/Runner.Worker')));
    const updated = await running(copy(join(dir, 'actions-runner-maws-2/bin.2.339.0/Runner.Worker')));
    // Not workers: a process whose argv[0] or arguments name one.
    const decoys = [await running(process.execPath, { argv0: join(dir, 'x/Runner.Worker') }), await running(process.execPath, { cwd: dir })];
    const result = spawnSync('python3', ['-I', join(hooks, 'runner-state.py'), '--workers'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const pids = result.stdout.trim().split(' ').map(Number);
    for (const pid of [spaced, updated]) assert.ok(pids.includes(pid), `${pid} in ${result.stdout}`);
    for (const pid of decoys) assert.ok(!pids.includes(pid), `${pid} is not a worker`);
  } finally {
    for (const child of children) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

// The drain at a job's end, against real processes. A stand-in Runner.Worker (a clone of node at the runner's worker
// path) runs the installed job-completed.sh as the mini's runner did (its Worker_*.log of 2026-10-18): as its own child,
// `/bin/bash -e <hook>`, in the job's workspace, with the job's RUNNER_TRACKING_ID, its output piped and waited for. Once the hook's output closes, the
// worker takes `finishing` ms (the runner's orphan cleanup and its report of the job's result: 4 s on the mini), says it
// reported, and exits. launchctl records each call with the time, and the RUNNER_TRACKING_ID and directory of the
// process that made it. The mini's listener acquires its next job about 2 s after a worker exits (09:58:58 → 09:59:00
// and 09:59:07 → 09:59:09 on 2026-10-18), so a stop must come well within that.
const nextJobAfter = 1000;
const standInWorker = `
const { spawn } = require('node:child_process');
const [hook, workspace, finishing] = process.argv.slice(1);
const started = Date.now();
const child = spawn('/bin/bash', ['-e', hook], { cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
child.stdout.on('data', (chunk) => { output += chunk; });
child.stderr.on('data', (chunk) => { output += chunk; });
child.on('close', (code) => {
  console.log(JSON.stringify({ event: 'hook closed', after: Date.now() - started, code, output }));
  setTimeout(() => { console.log(JSON.stringify({ event: 'reported', at: Date.now() })); process.exit(0); }, Number(finishing));
});`;
// The job-end waiters of one job: [pid, process group] of each process running `dialog-watch.sh --job-end <worker> …`.
const waiters = (hooksDir, worker) => spawnSync('ps', ['-axo', 'pid=,pgid=,command='], { encoding: 'utf8' }).stdout.split('\n')
  .filter((line) => line.includes(` ${hooksDir}/dialog-watch.sh --job-end ${worker} `))
  .map((line) => line.trim().split(/\s+/).slice(0, 2).map(Number));

async function jobEnd({ held = true, whileFinishing = () => {}, finishing = 400, standIn = true, env = {}, instance = 'actions-runner-maws' } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ci-kit-job-end-')));
  const runner = join(home, instance);
  const installed = join(runner, 'ci-kit/hooks');
  const workspace = join(runner, '_work/MAWS/MAWS');
  const logs = join(home, 'Library/Logs/ci-kit');
  const fakes = join(home, 'fakes');
  const temp = join(home, 'tmp');
  for (const dir of [installed, workspace, logs, fakes, temp, join(runner, 'bin')]) mkdirSync(dir, { recursive: true });
  for (const file of ['job-completed.sh', 'dialog.sh', 'dialog-watch.sh', 'quiet.sh', 'runner-state.py', 'instances.sh']) copyFileSync(join(hooks, file), join(installed, file));
  const script = (path, body) => { writeFileSync(path, `#!/bin/bash\n${body}\n`); chmodSync(path, 0o755); };
  script(join(installed, 'desktop-posture.sh'), 'exit 0');
  script(join(fakes, 'node'), 'echo "sweep $*"'); // the sweep's selection is mac-strays' to test
  const calls = join(home, 'launchctl.calls');
  script(join(fakes, 'launchctl'), `printf '%s|%s|%s|%s\\n' "$(perl -MTime::HiRes=time -e 'printf "%d", time * 1000')" "$*" "\${RUNNER_TRACKING_ID-unset}" "$PWD" >> '${calls}'`);
  const marker = join(logs, 'runner-drained');
  if (held) writeFileSync(marker, 'held at 2026-10-18T09:57:17Z: UserNotificationCenter since 2026-10-18T09:56:01Z\n');
  const worker = join(runner, 'bin/Runner.Worker');
  copyFileSync(process.execPath, worker, constants.COPYFILE_FICLONE);
  const hook = join(installed, 'job-completed.sh');
  const jobEnv = { HOME: home, TMPDIR: temp, PATH: `${fakes}:/usr/bin:/bin`, RUNNER_TRACKING_ID: 'github_0f3d', GITHUB_RUN_ID: '39116987843', GITHUB_JOB: 'e2e', ...env };
  const job = standIn
    ? spawn(worker, ['-e', standInWorker, hook, workspace, String(finishing)], { stdio: ['ignore', 'pipe', 'inherit'], env: jobEnv })
    : spawn(process.execPath, ['-e', standInWorker, hook, workspace, String(finishing)], { stdio: ['ignore', 'pipe', 'inherit'], env: jobEnv });
  const events = {};
  let detached;
  let buffered = '';
  job.stdout.on('data', (chunk) => {
    buffered += chunk;
    for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
      const event = JSON.parse(buffered.slice(0, at));
      buffered = buffered.slice(at + 1);
      events[event.event] = event;
      if (event.event === 'hook closed') {
        detached = { waiters: waiters(installed, job.pid), group: Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(job.pid)], { encoding: 'utf8' }).stdout) };
        whileFinishing(marker);
      }
    }
  });
  const exit = once(job, 'exit');
  try {
    await exit;
    // The drain is done once its waiter is gone.
    for (let waited = 0; waiters(installed, job.pid).length > 0; waited += 50) {
      assert.ok(waited < 15_000, 'the job-end waiter exits');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const log = existsSync(join(logs, 'mac-runner-hooks.log')) ? readFileSync(join(logs, 'mac-runner-hooks.log'), 'utf8') : '';
    const stops = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map((line) => {
      const [at, call, tracking, cwd] = line.split('|');
      return { at: Number(at), call, tracking, cwd };
    }) : [];
    const errors = existsSync(join(logs, 'dialog-watch.err.log')) ? readFileSync(join(logs, 'dialog-watch.err.log'), 'utf8') : '';
    return { events, detached, log, stops, errors, leftovers: readdirSync(temp) };
  } finally {
    job.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
  }
}

test('a quiet-window drain stops a busy runner only after its job reports and exits', macOnly, async () => {
  const d = desktop({ runner: 'busy' });
  quietSchedule(d, '05:00Z 06:00Z coordinator update\n');
  const held = d.watch(terminal);
  assert.deepEqual(held.launchctl, [], 'the running job is not signalled');
  const run = await jobEnd({ held: false, whileFinishing: (marker) => writeFileSync(marker, held.marker) });
  assert.equal(run.stops.length, 1);
  assert.ok(run.stops[0].at >= run.events.reported.at, 'the stop follows the result report');
  assert.ok(run.stops[0].at - run.events.reported.at < nextJobAfter, 'before the next job is acquired');
  assert.equal(run.errors, '');
});

test('a held runner is stopped when its job ends: after the worker reports and exits, before the next job', macOnly, async () => {
  const run = await jobEnd();
  assert.equal(run.events['hook closed'].code, 0, run.events['hook closed'].output);
  assert.ok(run.events['hook closed'].after < 6000, `the hook neither waits for the job's end nor leaves its output open (${run.events['hook closed'].after} ms)`);
  assert.deepEqual(run.leftovers, [], 'the ready file is gone');
  assert.deepEqual(run.stops.map((stop) => stop.call), [`kill SIGTERM gui/${uid}/${runnerAgent}`], run.log + run.errors);
  const [stop] = run.stops;
  const reported = run.events.reported.at;
  assert.ok(stop.at >= reported, `nothing stops the runner while the worker finishes (${stop.at - reported} ms)`);
  assert.ok(stop.at - reported < nextJobAfter, `stopped ${stop.at - reported} ms after the job reported`);
  // Detached from the job: the worker's orphan cleanup kills what carries its RUNNER_TRACKING_ID, the sweep what sits in
  // the workspace, and launchd what is left in the runner's process group.
  assert.deepEqual([stop.tracking, stop.cwd], ['unset', '/']);
  assert.ok(run.detached.waiters.length > 0, 'a waiter while the worker finishes');
  for (const [pid, group] of run.detached.waiters) assert.notEqual(group, run.detached.group, `${pid} is out of the job's process group`);
  assert.match(run.log, /dialog-watch run=39116987843 job=e2e drain: stopped the runner \(its job ended while it was held\); it waits for the drain to release/);
  // The hook returns only once the worker is watched, so even a worker that exits the moment the hook closes is seen.
  const abrupt = await jobEnd({ finishing: 0 });
  assert.deepEqual(abrupt.stops.map((stop) => stop.call), [`kill SIGTERM gui/${uid}/${runnerAgent}`], abrupt.log);
});

test('a held shared runner is stopped at its own job end, through its own agent', macOnly, async () => {
  const run = await jobEnd({ instance: 'actions-runner-maws-2' });
  assert.deepEqual(run.stops.map((stop) => stop.call), [`kill SIGTERM gui/${uid}/${runnerAgent}-2`], run.log + run.errors);
  assert.match(run.log, /drain: stopped shared runner 2 \(its job ended while it was held\); it waits for the drain to release/);
});

test('the job-end decision is the marker at the worker\'s exit: an episode opening while the job finishes stops it, one closing does not', macOnly, async () => {
  const free = await jobEnd({ held: false });
  assert.deepEqual([free.stops, free.log, free.errors], [[], '', ''], 'nothing held: nothing stopped, nothing logged');
  const opened = await jobEnd({ held: false, whileFinishing: (marker) => writeFileSync(marker, 'held at …\n') });
  assert.deepEqual(opened.stops.map((stop) => stop.call), [`kill SIGTERM gui/${uid}/${runnerAgent}`]);
  assert.ok(opened.stops[0].at >= opened.events.reported.at);
  const closed = await jobEnd({ whileFinishing: (marker) => unlinkSync(marker) });
  assert.deepEqual([closed.stops, closed.log], [[], '']);
});

test('a job end that cannot be watched stops nothing and says so; the watcher\'s confirmed idle read is left to stop it', macOnly, async () => {
  // A hook whose parent is not the runner's worker (run by hand, or by a runner that wraps its hooks).
  const unwatched = await jobEnd({ standIn: false });
  assert.deepEqual(unwatched.stops, []);
  assert.match(unwatched.log, /drain: the end of this job could not be watched \(not-worker\); the next idle read stops the runner/);
  // The wait has its deadline.
  const slow = await jobEnd({ finishing: 3000, env: { CI_KIT_JOB_END_WAIT: '1' } });
  assert.deepEqual(slow.stops, []);
  assert.match(slow.log, /drain: the end of this job could not be watched \(failed \(124\)\)/);
});

// A dialog on screen without focus counts as one in front (2026-10-21: a SecurityAgent keychain prompt sat on the
// mini's screen for hours with Terminal in front, and no alert opened).
const keychainPrompt = withWindow({ pid: 4711, layer: 2002, x: 1020, y: 400, width: 520, height: 260, bundle: 'com.apple.SecurityAgent', name: 'SecurityAgent' });
const onScreen = 'frontmost is 터미널; on screen: SecurityAgent (pid 4711, layer 2002, 520x260 at 1020,400)';

test('a dialog on screen without focus opens the episode on two reads and holds the runner; once its window is gone, three clear reads close it', () => {
  const d = desktop({ logOutput: keychainRequest });
  const first = d.watch(terminal, { at: 0, windows: keychainPrompt });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual([first.state.phase, first.state.name, first.state.since], ['pending', 'SecurityAgent', iso(T0)]);
  assert.ok(first.log.includes(`dialog-watch run=- job=- ${onScreen}: a system dialog; the episode opens if the next read sees it too\n`), first.log);
  const open = d.watch(terminal, { at: 60, windows: keychainPrompt });
  assert.equal(open.state.phase, 'open');
  const [create] = creates(open);
  assert.equal(argValue(create, '--title'), `ci-kit alert: mini: SecurityAgent since ${minute(T0)} (security request from security)`);
  assert.ok(argValue(create, '--body').includes('Dialog: SecurityAgent is on screen without focus (pid 4711, layer 2002, 520x260 at 1020,400)\nFrontmost app: 터미널\n'));
  assert.ok(open.log.includes(`${onScreen} since ${iso(T0)}: security request from security; the episode opens`), open.log);
  assert.notEqual(open.marker, null, 'the runner is held');
  // The process may run on without its window: the window is what counts.
  const closed = clearReads(open);
  assert.equal(closed.stateText, null);
  assert.equal(closed.marker, null);
  assert.deepEqual(closed.ghCalls.slice(-2).map((call) => call[1]), ['comment', 'close']);
});

test('a dialog that loses focus but stays on screen is the same episode', () => {
  const d = desktop();
  d.watch(security, { at: 0, windows: keychainPrompt });
  const open = d.watch(terminal, { at: 60, windows: keychainPrompt });
  assert.deepEqual([open.state.phase, open.state.since], ['open', iso(T0)]);
  const still = open.watch(terminal, { windows: keychainPrompt });
  assert.deepEqual([still.state.phase, still.state.clear], ['open', '0']);
  assert.equal(creates(still).length, 1);
});

test('a dialog on screen counts even when the app in front cannot be read', () => {
  const run = desktop().watch('', { windows: keychainPrompt });
  assert.equal(run.state.phase, 'pending');
  assert.match(run.log, /frontmost is unreadable; on screen: SecurityAgent \(pid 4711, .*\): a system dialog; the episode opens/);
  assert.doesNotMatch(run.log, /nothing changes/);
});

test('a window list that cannot be read is logged when that starts and when it ends, not at every read; a dialog in front still opens the episode', () => {
  const d = desktop();
  const missing = 'dialog-watch run=- job=- could not read the windows on screen (window-list is missing); a dialog is seen only in front until it can';
  const count = (run, line) => run.log.split('\n').filter((entry) => entry.endsWith(line)).length;
  let run = d.watch(terminal, { windowList: 'missing', windows: keychainPrompt });
  assert.equal(count(run, missing), 1);
  assert.equal(run.stateText, null, 'only the frontmost read decides');
  run = d.watch(terminal, { windowList: 'missing' });
  assert.equal(count(run, missing), 1, 'not again at the next read');
  run = d.watch(terminal, { windowList: 'hang' });
  assert.equal(count(run, 'could not read the windows on screen (window-list timed out); a dialog is seen only in front until it can'), 1);
  assert.deepEqual(run.ghSurvivors, []);
  run = d.watch(security, { windowList: 1 });
  run = d.watch(security, { windowList: 1 });
  assert.equal(run.state.phase, 'open');
  assert.equal(count(run, 'could not read the windows on screen (window-list failed (1)); a dialog is seen only in front until it can'), 1);
  run = d.watch(terminal);
  assert.equal(count(run, 'the windows on screen read again'), 1);
  run = d.watch(terminal);
  assert.equal(count(run, 'the windows on screen read again'), 1, 'once');
});

test('display drift between jobs opens one episode, holds every runner, and clears only after matching reads', () => {
  const d = desktop({ env: { CI_KIT_DISPLAY: '2560x1440@2x', CI_KIT_MACHINE: 'ec2' } });
  d.instance(2, 'idle');
  d.display('1920x1080@1x');
  assert.equal(d.watch(terminal).state.phase, 'pending');
  const held = d.watch(terminal);
  assert.equal(held.state.phase, 'open');
  assert.match(held.state.source, /display 1920x1080@1x, expected 2560x1440@2x/);
  assert.ok(held.marker);
  assert.equal(held.launchctl.filter((line) => line.startsWith('kill SIGTERM')).length, 2);
  const refused = d.hook(terminal);
  assert.equal(refused.status, 1);
  assert.equal(refused.ghCalls.filter((call) => call[1] === 'create').length, 1);
  d.display('2560x1440@2x');
  assert.equal(d.watch(terminal).state.clear, '1');
  d.display('fail');
  assert.equal(d.watch(terminal).state.clear, '0', 'unreadable is not recovery');
  d.display('2560x1440@2x');
  assert.equal(d.watch(terminal).state.clear, '1');
  assert.equal(d.watch(terminal).state.clear, '2');
  const clear = d.watch(terminal);
  assert.equal(clear.state, null);
  assert.equal(clear.marker, null);
  assert.equal(clear.ghCalls.filter((call) => call[1] === 'close').length, 1);
});

test('a display fault is seen even without a frontmost read; changing wrong modes still opens the episode', () => {
  const d = desktop({ env: { CI_KIT_DISPLAY: '2560x1440@2x' } });
  d.display('1920x1080@1x');
  assert.equal(d.watch('').state.phase, 'pending');
  d.display('1280x720@1x');
  const run = d.watch('');
  assert.equal(run.state.phase, 'open');
  assert.ok(run.marker);
});

test('changing display modes cannot mask a persistent dialog on a configured machine', () => {
  const d = desktop({ env: { CI_KIT_DISPLAY: '2560x1440@2x' } });
  const first = d.watch(security);
  assert.deepEqual([first.state.phase, first.state.name], ['pending', 'SecurityAgent']);
  assert.equal(first.marker, null);
  d.display('1920x1080@1x');
  let run = d.watch(security);
  assert.deepEqual([run.state.phase, run.state.name, run.state.since], ['open', 'Display', iso(T0)]);
  assert.ok(run.marker, 'the second blocked read holds the runner despite the attribution change');
  for (const mode of ['2560x1440@2x', '1920x1080@1x']) {
    d.display(mode);
    run = run.watch(security);
    assert.deepEqual([run.state.phase, run.state.since, run.state.clear], ['open', iso(T0), '0']);
    assert.ok(run.marker);
    assert.equal(creates(run).length, 1, 'changing attribution does not create another alert');
  }
});

test('a refused job adopts a configured pending readiness read across attribution changes', () => {
  for (const [before, after, kind] of [
    ['2560x1440@2x', '1920x1080@1x', 'Display'],
    ['1920x1080@1x', '2560x1440@2x', 'SecurityAgent'],
  ]) {
    const d = desktop({ env: { CI_KIT_DISPLAY: '2560x1440@2x' } });
    d.display(before);
    d.watch(security, { at: 0 });
    d.display(after);
    const job = d.hook(security, { at: 20 });
    assert.equal(job.status, 1);
    assert.deepEqual([job.state.phase, job.state.name, job.state.since], ['open', kind, iso(T0)]);
    assert.equal(creates(job).length, 1);
    assert.ok(argValue(creates(job)[0], '--body').includes(`First seen: ${iso(T0)}\n`));
  }
});

test('an unconfigured refused job does not adopt a different pending dialog', () => {
  const d = desktop();
  d.watch(security, { at: 0 });
  const job = d.hook(notification, { at: 20 });
  assert.equal(job.status, 1);
  assert.deepEqual([job.state.phase, job.state.name, job.state.since], ['open', 'UserNotificationCenter', iso(T0 + 20)]);
  assert.equal(creates(job).length, 1);
});

test('changing dialogs cannot mask consecutive display faults or release their hold', () => {
  const d = desktop({ env: { CI_KIT_DISPLAY: '2560x1440@2x' } });
  d.display('1920x1080@1x');
  const first = d.watch(terminal);
  assert.deepEqual([first.state.phase, first.state.name], ['pending', 'Display']);
  assert.equal(first.marker, null);
  assert.equal(creates(first).length, 0);
  let run = d.watch(security);
  assert.deepEqual([run.state.phase, run.state.name, run.state.since], ['open', 'Display', iso(T0)]);
  assert.ok(run.marker, 'the second consecutive display fault holds the runner despite the dialog');
  assert.equal(creates(run).length, 1);
  for (const front of [terminal, security]) {
    run = run.watch(front);
    assert.deepEqual([run.state.phase, run.state.name, run.state.since], ['open', 'Display', iso(T0)]);
    assert.ok(run.marker);
    assert.equal(creates(run).length, 1, 'changing dialogs do not create another alert');
  }
  d.display('2560x1440@2x');
  for (let i = 0; i < 3; i++) {
    run = run.watch(security);
    assert.deepEqual([run.state.phase, run.state.clear], ['open', '0']);
    assert.ok(run.marker, 'restoring the display does not release a dialog-blocked desktop');
  }
  assert.equal(run.ghCalls.filter((call) => call[1] === 'close').length, 0);
  run = clearReads(run, 2);
  assert.equal(run.state.clear, '2');
  assert.ok(run.marker);
  run = run.watch(terminal);
  assert.equal(run.state, null);
  assert.equal(run.marker, null);
  assert.equal(creates(run).length, 1);
  assert.equal(run.ghCalls.filter((call) => call[1] === 'close').length, 1);
});

test('a watcher ignores transient probe misses but holds persistent ones; a dialog and display share recovery', () => {
  const d = desktop({ env: { CI_KIT_DISPLAY: '2560x1440@2x' } });
  d.display('fail\n2560x1440@2x');
  assert.equal(d.watch(terminal).state, null);
  d.display('fail');
  assert.equal(d.watch(terminal).state.phase, 'pending');
  assert.equal(d.watch(terminal).state.phase, 'open');
  d.display('2560x1440@2x');
  assert.equal(d.watch(asnShape('SecurityAgent')).state.clear, '0');
  d.watch(terminal);
  d.watch(terminal);
  assert.equal(d.watch(terminal).state, null);
});

// Exercise the real activity reader: fake only ioreg and the remote process/log sources.
function activity(d, idleSeconds, remote = 'screensharing') {
  writeFileSync(join(d.dir, 'hid-idle'), String(idleSeconds * 1e9));
  writeFileSync(join(d.dir, 'remote-processes'), `    1 launchd\n${remote === 'screensharing' ? '  690 screensharingd\n' : remote === 'parsec' ? '  444 /Applications/Parsec.app/Contents/MacOS/parsecd\n' : ''}`);
  mkdirSync(join(d.dir, '.parsec'), { recursive: true });
  writeFileSync(join(d.dir, '.parsec/log.txt'), remote === 'parsec' ? '[I 2026-10-29 08:00:00] owner#123 connected.\n' : '[F 2026-10-29 08:00:00] ===== Parsec: Started =====\n');
}

test('desktop in use holds every host runner without an alert, leaving a busy job alone', () => {
  for (const remote of ['screensharing', 'parsec']) {
    const d = desktop();
    d.instance(2, 'idle'); d.instance(3, 'busy');
    activity(d, 20, remote);
    const run = d.watch(terminal);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.marker, new RegExp(`desktop in use.*remote=${remote}.*120 s`));
    assert.match(run.log, /drain: holding the runners: desktop in use/);
    assert.deepEqual(run.launchctl, [kill, `${kill}-2`]);
    assert.match(run.log, /shared runner 3 stops when it ends/);
    assert.equal(run.stateText, null);
    assert.deepEqual(run.ghCalls, []);
  }
});

test('desktop activity needs both a viewer and recent input, releasing at the span or viewer exit', () => {
  for (const [seconds, remote] of [[120, 'screensharing'], [1000, 'screensharing'], [0, 'none']]) {
    const d = desktop(); activity(d, seconds, remote);
    assert.equal(d.watch(terminal).marker, null);
  }
  for (const releaseBy of ['idle', 'disconnect']) {
    const d = desktop(); activity(d, 119);
    assert.notEqual(d.watch(terminal).marker, null);
    activity(d, releaseBy === 'idle' ? 120 : 0, releaseBy === 'idle' ? 'screensharing' : 'none');
    const released = d.watch(terminal);
    assert.equal(released.marker, null);
    assert.match(released.log, /drain: released/);
    assert.deepEqual(released.ghCalls, []);
  }
});

test('desktop activity coexists with quiet windows and an open episode; each reason releases independently', () => {
  const d = desktop(); activity(d, 0);
  quietSchedule(d, '05:12Z 05:14Z coordinator update\n');
  d.watch(security, { at: 0 });
  const all = d.watch(security, { at: 60 });
  assert.match(all.marker, /quiet window/); assert.match(all.marker, /desktop in use/); assert.match(all.marker, /SecurityAgent/);
  activity(d, 120);
  const other = d.watch(security, { at: 70 });
  assert.doesNotMatch(other.marker, /desktop in use/);
  assert.match(other.marker, /quiet window.*SecurityAgent/);
  activity(d, 0);
  const onlyActivity = clearReads(other);
  assert.match(onlyActivity.marker, /desktop in use/);
  assert.doesNotMatch(onlyActivity.marker, /quiet window|SecurityAgent/);
  assert.equal(creates(onlyActivity).length, 1, 'only the dialog opens an issue');
  activity(d, 120);
  assert.equal(d.watch(terminal).marker, null);
});

test('desktop activity uses the operator threshold and unknown HID input never holds', () => {
  const d = desktop({ env: { CI_KIT_DESKTOP_IDLE_SECONDS: '30' } });
  activity(d, 29); assert.match(d.watch(terminal).marker, /30 s/);
  activity(d, 30); assert.equal(d.watch(terminal).marker, null);
  activity(d, 1); writeFileSync(join(d.dir, 'hid-idle'), 'not readable');
  assert.equal(d.watch(terminal).marker, null);
});
