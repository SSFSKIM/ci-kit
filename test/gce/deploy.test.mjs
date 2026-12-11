// gce/deploy.sh against a fake gcloud (fake-gcloud.mjs). network: for every placement region of the shipped gce.json, a
// subnetwork with Private Google Access, and a Cloud Router with a Cloud NAT (spec 2026-10-21 M6: job and bake VMs have
// no external address); what exists is converged and kept, never deleted; an ingress rule on the network still stops
// it. launcher-schedule: the minute tick and the EC2 guard's trigger. alert: the log-based metrics and the policies
// that mail the owner, A13's, M6's and the silent EC2 guard's (ci-kit#222). The project: CI_KIT_PROJECT, else the
// checkout's gce.json's, in every call and in the env of each service and job that reads gce.json at runtime.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGceConfig } from '../../gce/launcher/config.mjs';
import { subnetsOf } from '../../gce/subnets.mjs';

const SCRIPT = fileURLToPath(new URL('../../gce/deploy.sh', import.meta.url));
const FAKE = fileURLToPath(new URL('./fake-gcloud.mjs', import.meta.url));
const SHIPPED = subnetsOf(parseGceConfig(readFileSync(new URL('../../pool/config/gce.json', import.meta.url), 'utf8')));
const REGIONS = [...new Set(SHIPPED.map((s) => s.region))];

const NAT_FLAGS = [
  '--auto-allocate-nat-external-ips', '--nat-all-subnet-ip-ranges',
  '--enable-dynamic-port-allocation', '--no-enable-endpoint-independent-mapping', '--min-ports-per-vm=1024', '--max-ports-per-vm=65536',
  '--enable-logging', '--log-filter=ERRORS_ONLY',
];

// Runs `deploy.sh <part>` (or its parts, a list) against `state`, with `env` over this process's (CI_KIT_PROJECT only
// from `env`): {status, stdout, stderr, calls (each an argv), projects (each call's --project), state (after)}.
function deploy(part, state, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-kit-deploy-'));
  try {
    const gcloud = join(dir, 'gcloud');
    writeFileSync(gcloud, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
    chmodSync(gcloud, 0o755);
    // The script's waits (a policy retried while its metric propagates) pass at once.
    writeFileSync(join(dir, 'sleep'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'sleep'), 0o755);
    const files = { FAKE_GCLOUD_STATE: join(dir, 'state.json'), FAKE_GCLOUD_LOG: join(dir, 'calls') };
    const empty = { network: false, subnets: [], routers: [], nats: [], firewall: [], metrics: [], channel: null, policies: [] };
    writeFileSync(files.FAKE_GCLOUD_STATE, JSON.stringify({ ...empty, ...state }));
    writeFileSync(files.FAKE_GCLOUD_LOG, '');
    const path = [dir, dirname(process.execPath), process.env.PATH].join(':');
    const { CI_KIT_PROJECT: _, ...inherited } = process.env;
    const run = spawnSync('bash', [SCRIPT, ...[part].flat()], { encoding: 'utf8', env: { ...inherited, ...env, ...files, PATH: path }, timeout: 30_000 });
    const logged = readFileSync(files.FAKE_GCLOUD_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, calls: logged.map((l) => l.args), projects: logged.map((l) => l.project),
      state: JSON.parse(readFileSync(files.FAKE_GCLOUD_STATE, 'utf8')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('bake-check deploys an additive job with the bake timeout, its invoker and viewers on both jobs', () => {
  const ordinary = deploy('bake', {});
  assert.equal(ordinary.status, 0, ordinary.stderr);
  const run = deploy('bake-check', ordinary.state);
  assert.equal(run.status, 0, run.stderr);
  const [job] = verb(run.calls, 'run', 'jobs', 'deploy', 'ci-kit-bake-check');
  assert.ok(job.includes('--update-env-vars=CI_KIT_PROJECT=ssfskim-ci-pool,CI_KIT_BAKE_IF_STALE=1'));
  assert.ok(job.includes('--args=node,gce/bake/bake.mjs'));
  assert.ok(job.includes('--service-account=ci-kit-launcher@ssfskim-ci-pool.iam.gserviceaccount.com'));
  for (const flag of ['--task-timeout=', '--tasks=', '--max-retries=']) {
    assert.equal(job.find(a => a.startsWith(flag)), ordinary.state.jobs['ci-kit-bake'].find(a => a.startsWith(flag)));
  }
  assert.deepEqual(run.state.jobs['ci-kit-bake'], ordinary.state.jobs['ci-kit-bake'], 'the existing job is not redeployed');
  const grants = verb(run.calls, 'run', 'jobs', 'add-iam-policy-binding');
  assert.deepEqual(grants.map(c => [c[3], c.find(a => a.startsWith('--role='))]).sort(), [
    ['ci-kit-bake', '--role=roles/run.viewer'],
    ['ci-kit-bake-check', '--role=roles/run.invoker'],
    ['ci-kit-bake-check', '--role=roles/run.viewer'],
  ]);
  assert.ok(grants.every(c => c.includes('--member=serviceAccount:ci-kit-launcher@ssfskim-ci-pool.iam.gserviceaccount.com')));
  assert.deepEqual(run.calls.filter(c => c[0] === 'scheduler'), []);
});

// Review of #239 (P2): the bake smokes every placement in turn, so its GCE envelope grows with the placement list; a
// fixed 180 min ran short at ten placements (30 builder + 10 x 15 smoke + 10 real job).
test('the bake job\'s timeout follows the placement count and the EC2 accounts', () => {
  const run = deploy('bake', {});
  assert.equal(run.status, 0, run.stderr);
  const kit = (f) => JSON.parse(readFileSync(new URL(`../../pool/config/${f}`, import.meta.url), 'utf8'));
  const want = 60 + 15 * kit('gce.json').placements.length + 165 * kit('ec2.json').accounts.length;
  assert.equal(run.state.jobs['ci-kit-bake'].find((a) => a.startsWith('--task-timeout=')), `--task-timeout=${want}m`);
});

// Review of #239 (P2): the counts reach Bash as one number computed in Node, never as text from the file.
test('a gce.json whose placements are not a list stops the bake deploy before any job is deployed', () => {
  for (const placements of ['"8); touch pwned; echo $((1"', '{}', '[]']) {
    const root = mkdtempSync(join(tmpdir(), 'ci-kit-deploy-bad-'));
    try {
      for (const d of ['gce', 'pool/config', 'bin']) mkdirSync(join(root, d), { recursive: true });
      copyFileSync(SCRIPT, join(root, 'gce/deploy.sh'));
      writeFileSync(join(root, 'pool/config/gce.json'), `{"project": "ssfskim-ci-pool", "placements": ${placements}}`);
      writeFileSync(join(root, 'bin/gcloud'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALLS"\n', { mode: 0o755 });
      writeFileSync(join(root, 'bin/git'), `#!/bin/sh\necho ${'0'.repeat(40)}\n`, { mode: 0o755 }); // the root is no checkout
      writeFileSync(join(root, 'calls'), '');
      const run = spawnSync('bash', [join(root, 'gce/deploy.sh'), 'bake'], { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, CALLS: join(root, 'calls') } });
      assert.notEqual(run.status, 0, placements);
      assert.doesNotMatch(readFileSync(join(root, 'calls'), 'utf8'), /jobs deploy/, placements);
      assert.equal(existsSync(join(root, 'pwned')), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('bake-schedule creates or updates both schedules without changing the weekly cadence or target', () => {
  for (const state of [{}, { schedules: { 'ci-kit-bake-weekly': [], 'ci-kit-bake-check-hourly': [] } }]) {
    const run = deploy('bake-schedule', state);
    assert.equal(run.status, 0, run.stderr);
    const calls = verb(run.calls, 'scheduler', 'jobs', state.schedules ? 'update' : 'create');
    assert.equal(calls.length, 2);
    const weekly = run.state.schedules['ci-kit-bake-weekly'];
    assert.ok(weekly.includes('--schedule=0 18 * * 0'));
    assert.ok(weekly.includes('--uri=https://run.googleapis.com/v2/projects/ssfskim-ci-pool/locations/us-central1/jobs/ci-kit-bake:run'));
    const hourly = run.state.schedules['ci-kit-bake-check-hourly'];
    assert.ok(hourly.includes('--schedule=23 * * * *'));
    assert.ok(hourly.includes('--uri=https://run.googleapis.com/v2/projects/ssfskim-ci-pool/locations/us-central1/jobs/ci-kit-bake-check:run'));
    for (const schedule of [weekly, hourly]) {
      assert.ok(schedule.includes('--time-zone=Etc/UTC'));
      assert.ok(schedule.includes('--http-method=POST'));
      assert.ok(schedule.includes('--oauth-service-account-email=ci-kit-launcher@ssfskim-ci-pool.iam.gserviceaccount.com'));
    }
  }
});

test('launcher-schedule creates or updates the minute tick and the 15-minute guard trigger, both as the launcher\'s caller', () => {
  const launcher = { 'ci-kit-launcher': pinned('ci-kit-launcher') };
  for (const schedules of [undefined, { 'ci-kit-launcher-tick': [], 'ci-kit-pool-guard': [] }]) {
    const run = deploy('launcher-schedule', { services: launcher, schedules });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(verb(run.calls, 'scheduler', 'jobs', schedules ? 'update' : 'create').length, 2);
    const tick = run.state.schedules['ci-kit-launcher-tick'];
    assert.ok(tick.includes('--schedule=* * * * *'));
    assert.ok(tick.includes('--uri=https://ci-kit-launcher.run.app/tick'));
    const guard = run.state.schedules['ci-kit-pool-guard'];
    assert.ok(guard.includes('--schedule=*/15 * * * *'));
    assert.ok(guard.includes('--uri=https://ci-kit-launcher.run.app/guard'));
    for (const schedule of [tick, guard]) {
      assert.ok(schedule.includes('--time-zone=Etc/UTC'));
      assert.ok(schedule.includes('--http-method=POST'));
      assert.ok(schedule.includes('--oidc-service-account-email=ci-kit-launcher@ssfskim-ci-pool.iam.gserviceaccount.com'));
      assert.ok(schedule.includes('--oidc-token-audience=https://ci-kit-launcher.run.app'));
    }
    // A cold /guard's bounded path is 140 s; a retry could dispatch again after a 500 that followed an accepted dispatch.
    assert.ok(guard.includes('--attempt-deadline=180s'));
    assert.ok(guard.includes('--max-retry-attempts=0'));
  }
});

const network = (state) => deploy('network', state);
const verb = (calls, ...words) => calls.filter((c) => words.every((w, i) => c[i] === w));

test('a new network: each placement region gets its subnetwork with Private Google Access, a Cloud Router and a Cloud NAT', () => {
  const run = network({});
  assert.equal(run.status, 0, run.stderr);
  assert.equal(verb(run.calls, 'compute', 'networks', 'create').length, 1);
  for (const { name, region } of SHIPPED) {
    const [create] = verb(run.calls, 'compute', 'networks', 'subnets', 'create', name).filter((c) => c.includes(`--region=${region}`));
    assert.ok(create?.includes('--enable-private-ip-google-access'), `${name} is created with Private Google Access`);
  }
  for (const region of REGIONS) {
    assert.deepEqual(verb(run.calls, 'compute', 'routers', 'create').filter((c) => c.includes(`--region=${region}`)),
      [['compute', 'routers', 'create', 'ci-kit-router', '--network=ci-kit', `--region=${region}`, '--description=ci-kit: Cloud NAT for pool and bake VMs, which have no external address']]);
    assert.deepEqual(verb(run.calls, 'compute', 'routers', 'nats', 'create').filter((c) => c.includes(`--region=${region}`)),
      [['compute', 'routers', 'nats', 'create', 'ci-kit-nat', '--router=ci-kit-router', `--region=${region}`, ...NAT_FLAGS]]);
  }
  assert.deepEqual(run.state.nats.sort(), [...REGIONS].sort());
  assert.ok(run.state.subnets.every((s) => s.pga));
  assert.equal(run.stderr, '');
});

test('an existing network is converged, never rebuilt: Private Google Access turned on, the NAT updated to the same settings, nothing deleted', () => {
  const subnets = SHIPPED.map((s, i) => ({ ...s, range: `10.64.${16 * i}.0/20`, pga: false }));
  const run = network({ network: true, subnets, routers: REGIONS, nats: REGIONS });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls.filter((c) => c.includes('create')), [], 'nothing is created');
  assert.deepEqual(run.calls.filter((c) => c.includes('delete')), [], 'nothing is deleted');
  for (const { name, region } of SHIPPED) {
    assert.deepEqual(verb(run.calls, 'compute', 'networks', 'subnets', 'update', name).filter((c) => c.includes(`--region=${region}`)),
      [['compute', 'networks', 'subnets', 'update', name, `--region=${region}`, '--enable-private-ip-google-access']]);
  }
  for (const region of REGIONS) {
    assert.deepEqual(verb(run.calls, 'compute', 'routers', 'nats', 'update').filter((c) => c.includes(`--region=${region}`)),
      [['compute', 'routers', 'nats', 'update', 'ci-kit-nat', '--router=ci-kit-router', `--region=${region}`, ...NAT_FLAGS]]);
  }
  assert.deepEqual(run.state.subnets.map((s) => s.range), subnets.map((s) => s.range), 'the ranges are left as they are');
});

test('a subnetwork that has Private Google Access already is not updated', () => {
  const subnets = SHIPPED.map((s, i) => ({ ...s, range: `10.64.${16 * i}.0/20`, pga: true }));
  const run = network({ network: true, subnets, routers: REGIONS, nats: REGIONS });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(verb(run.calls, 'compute', 'networks', 'subnets', 'update'), []);
});

// Today's network (2026-10-21): us-central1 and us-west4 have their subnetworks, routers and NATs. The shipped
// placements' other regions get theirs, each on its own /20 after those two; what exists is not touched.
test('today\'s network and the shipped placements: the two subnetworks that exist kept, each new region on the next free /20', () => {
  const today = [
    { name: 'ci-kit-us-central1', region: 'us-central1', range: '10.64.0.0/20', pga: true },
    { name: 'ci-kit-us-west4', region: 'us-west4', range: '10.64.16.0/20', pga: true },
  ];
  const run = network({ network: true, subnets: today, routers: ['us-central1', 'us-west4'], nats: ['us-central1', 'us-west4'] });
  assert.equal(run.status, 0, run.stderr);
  const created = verb(run.calls, 'compute', 'networks', 'subnets', 'create').map((c) => c[4]).sort();
  assert.deepEqual(created, SHIPPED.filter((s) => !today.some((t) => t.name === s.name && t.region === s.region)).map((s) => s.name).sort());
  assert.deepEqual(verb(run.calls, 'compute', 'networks', 'subnets', 'update'), [], 'the two that exist are left as they are');
  assert.deepEqual(run.state.subnets.slice(0, 2), today);
  const ranges = run.state.subnets.map((s) => s.range);
  assert.equal(new Set(ranges).size, ranges.length, 'no two subnetworks share a range');
  assert.deepEqual(ranges.slice(2).sort(), ['10.64.32.0/20', '10.64.48.0/20', '10.64.64.0/20']);
  assert.deepEqual(run.state.nats.sort(), [...REGIONS].sort(), 'a router and NAT in each new region');
});

test('a rule allowing ingress into the network still stops the deploy', () => {
  const run = network({ firewall: ['ci-kit-ssh\tci-kit\tINGRESS\tFalse\ttcp:22', 'default-ssh\tdefault\tINGRESS\tFalse\ttcp:22'] });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /network ci-kit has rules allowing ingress: ci-kit-ssh/);
});

// A manual rollback pins a service's traffic to an older revision (update-traffic --to-revisions=<old>=100); a later
// `gcloud run deploy` then creates the new revision at 0%, and the deploy used to report ok. Each service's deploy
// sends all traffic to its latest ready revision and checks that revision serves.
const pinned = (name) => ({ revisions: 1, latestReady: `${name}-00001-old`, traffic: [{ revisionName: `${name}-00001-old`, percent: 100, latestRevision: false }] });
for (const [part, service] of [['launcher', 'ci-kit-launcher'], ['webhook', 'ci-kit-webhook']]) {
  test(`${part}: traffic pinned to an older revision moves to the one just deployed`, () => {
    const run = deploy(part, { services: { 'ci-kit-launcher': pinned('ci-kit-launcher'), 'ci-kit-webhook': pinned('ci-kit-webhook') } });
    assert.equal(run.status, 0, run.stderr);
    const svc = run.state.services[service];
    assert.deepEqual(svc.traffic, [{ revisionName: `${service}-00002-new`, percent: 100, latestRevision: true }]);
    assert.ok(verb(run.calls, 'run', 'services', 'update-traffic', service).some((c) => c.includes('--to-latest')));
  });

  // Review of ca1fda2 (P2): the helper runs in a command substitution, where errexit is off; a failed update-traffic
  // must still fail the deploy, though the read after it would show the new revision serving (traffic that follows
  // the latest moved with the deploy).
  test(`${part}: a failed update-traffic fails the deploy`, () => {
    const following = (name) => ({ revisions: 1, latestReady: `${name}-00001-old`, traffic: [{ revisionName: `${name}-00001-old`, percent: 100, latestRevision: true }], trafficFails: true });
    const run = deploy(part, { services: { 'ci-kit-launcher': following('ci-kit-launcher'), 'ci-kit-webhook': following('ci-kit-webhook') } });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /update-traffic\) failed/);
    assert.doesNotMatch(run.stdout ?? '', new RegExp(`${part} ok`));
  });

  test(`${part}: a deploy whose revision does not serve fails, naming what does`, () => {
    const run = deploy(part, { services: { 'ci-kit-launcher': { ...pinned('ci-kit-launcher'), stuck: true }, 'ci-kit-webhook': { ...pinned('ci-kit-webhook'), stuck: true } } });
    assert.equal(run.status, 1);
    assert.match(run.stderr, new RegExp(`${service}: its latest revision ${service}-00002-new does not serve all traffic: ${service}-00001-old 100%`));
  });
}

test('alert: each failure the owner is mailed for has its log-based metric and a policy on it, on one channel', () => {
  const run = deploy('alert', {});
  assert.equal(run.status, 0, run.stderr);
  const filters = Object.fromEntries(run.state.metrics.map((m) => [m.name, m.filter]));
  assert.deepEqual(Object.keys(filters), ['ci-kit-launcher-tick-failed', 'ci-kit-runner-never-online', 'ci-kit-nat-dropped', 'ci-kit-pool-guard-silent', 'ci-kit-pool-guard-trigger-failed']);
  assert.equal(filters['ci-kit-launcher-tick-failed'],
    'resource.type="cloud_scheduler_job" AND resource.labels.job_id="ci-kit-launcher-tick" AND severity>=ERROR');
  // What the launcher logs for a VM whose runner never came online (launcher.mjs reportNeverOnline). `=` matches the
  // whole value, so the console tail logged beside it (runner-never-online-console) is evidence, never a second count.
  assert.equal(filters['ci-kit-runner-never-online'],
    'resource.type="cloud_run_revision" AND resource.labels.service_name="ci-kit-launcher" AND severity>=ERROR AND jsonPayload.event="runner-never-online"');
  // A connection a NAT dropped (logged by its ERRORS_ONLY filter: out of ports, or no address to allocate).
  assert.equal(filters['ci-kit-nat-dropped'],
    'resource.type="nat_gateway" AND resource.labels.gateway_name="ci-kit-nat" AND jsonPayload.allocation_status="DROPPED"');
  const policies = Object.fromEntries(run.state.policies.map((p) => [p.conditions[0].conditionThreshold.filter, p]));
  const on = (metric, resource) => policies[`metric.type="logging.googleapis.com/user/${metric}" AND resource.type="${resource}"`];
  assert.equal(on('ci-kit-launcher-tick-failed', 'cloud_scheduler_job').conditions[0].conditionThreshold.thresholdValue, 2, 'three failed ticks');
  assert.equal(on('ci-kit-runner-never-online', 'cloud_run_revision').conditions[0].conditionThreshold.thresholdValue, 0, 'any');
  assert.equal(on('ci-kit-nat-dropped', 'nat_gateway').conditions[0].conditionThreshold.thresholdValue, 0, 'any');
  // What the launcher's /guard logs while no pool-guard run has succeeded in an hour (guard.mjs).
  assert.equal(filters['ci-kit-pool-guard-silent'],
    'resource.type="cloud_run_revision" AND resource.labels.service_name="ci-kit-launcher" AND severity>=ERROR AND jsonPayload.event="pool-guard-silent"');
  assert.equal(on('ci-kit-pool-guard-silent', 'cloud_run_revision').conditions[0].conditionThreshold.thresholdValue, 0, 'any');
  // The guard's trigger runs every 15 minutes: two failed executions in an hour, so that one bad call does not mail.
  assert.equal(filters['ci-kit-pool-guard-trigger-failed'],
    'resource.type="cloud_scheduler_job" AND resource.labels.job_id="ci-kit-pool-guard" AND severity>=ERROR');
  const trigger = on('ci-kit-pool-guard-trigger-failed', 'cloud_scheduler_job').conditions[0].conditionThreshold;
  assert.equal(trigger.thresholdValue, 1);
  assert.equal(trigger.aggregations[0].alignmentPeriod, '3600s');
  assert.equal(run.state.policies.length, 5);
  for (const p of run.state.policies) {
    assert.deepEqual(p.notificationChannels, [run.state.channel]);
    assert.deepEqual(p.userLabels, { 'ci-kit': 'alert' });
    if (p.displayName !== 'ci-kit EC2 guard trigger failing') assert.equal(p.conditions[0].conditionThreshold.aggregations[0].alignmentPeriod, '600s');
    assert.ok(p.documentation.content.length > 0);
  }
});

test('alert: a policy refused because its new metric is not visible yet is retried until it is', () => {
  const run = deploy('alert', { metricPending: 2 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.state.policies.length, 5);
  assert.equal(verb(run.calls, 'alpha', 'monitoring', 'policies', 'create').length, 7);
  assert.match(run.stderr, /ci-kit-launcher-tick-failed not visible to Monitoring yet/);
});

test('alert: any other refusal of a policy fails the deploy at once, naming it', () => {
  const run = deploy('alert', { policyFails: 'PERMISSION_DENIED: monitoring.alertPolicies.create' });
  assert.equal(run.status, 1);
  assert.equal(verb(run.calls, 'alpha', 'monitoring', 'policies', 'create').length, 1);
  assert.match(run.stderr, /policy 'ci-kit launcher ticks failing': .*PERMISSION_DENIED/);
});

test('alert: run again, it creates nothing', () => {
  const first = deploy('alert', {});
  const again = deploy('alert', first.state);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(again.calls.filter((c) => c.includes('create')), []);
});

// base: the job VMs' serial lines are excluded from Cloud Logging, but for the git watchdog's records.
const SERIAL = '(log_id("serialconsole.googleapis.com/serial_port_1_output") OR log_id("serialconsole.googleapis.com/serial_port_debug_output"))';
const KEPT = `${SERIAL} AND NOT textPayload:"git watchdog"`;
test('base: the serial console exclusion is added, or its filter converged, to keep the git watchdog\'s records', () => {
  const sinkUpdates = (calls) => calls.filter((c) => c.slice(0, 4).join(' ') === 'logging sinks update _Default');
  const fresh = deploy('base', {});
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.deepEqual(fresh.state.exclusions, [{ name: 'ci-kit-serial-console', filter: KEPT }]);
  const old = deploy('base', { exclusions: [{ name: 'other', filter: 'x' }, { name: 'ci-kit-serial-console', filter: SERIAL }] });
  assert.equal(old.status, 0, old.stderr);
  assert.deepEqual(old.state.exclusions, [{ name: 'other', filter: 'x' }, { name: 'ci-kit-serial-console', filter: KEPT }]);
  assert.ok(sinkUpdates(old.calls)[0].includes(`--update-exclusion=name=ci-kit-serial-console,filter=${KEPT}`));
  const again = deploy('base', old.state);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(sinkUpdates(again.calls), [], 'a converged exclusion is left alone');
});

// Which project a deployment works in is its own (gce/launcher/config.mjs parseGceConfig): a new stack in another
// project deploys from the same main while the live one runs.
const SHIPPED_PROJECT = JSON.parse(readFileSync(new URL('../../pool/config/gce.json', import.meta.url), 'utf8')).project;
// The NAME=VALUE list of a call's --set-env-vars (or --update-env-vars: `how` 'update').
const envOf = (call, how = 'set') => call.find((a) => a.startsWith(`--${how}-env-vars=`))?.slice(`--${how}-env-vars=`.length).split(',');
for (const [label, env, project, other] of [
  ['gce.json\'s', {}, SHIPPED_PROJECT, 'ssfskim-ci-kit'],
  ['CI_KIT_PROJECT, over gce.json\'s,', { CI_KIT_PROJECT: 'ssfskim-ci-kit' }, 'ssfskim-ci-kit', SHIPPED_PROJECT],
]) {
  test(`every part works in ${label} project, and the launcher and both bake jobs get it as CI_KIT_PROJECT (added to the bake jobs' env)`, () => {
    const run = deploy([], {}, env);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual([...new Set(run.projects)], [project], 'every gcloud call');
    assert.ok(envOf(verb(run.calls, 'run', 'deploy', 'ci-kit-launcher')[0]).includes(`CI_KIT_PROJECT=${project}`));
    const [bake] = verb(run.calls, 'run', 'jobs', 'deploy', 'ci-kit-bake');
    const [check] = verb(run.calls, 'run', 'jobs', 'deploy', 'ci-kit-bake-check');
    assert.deepEqual(envOf(bake, 'update'), [`CI_KIT_PROJECT=${project}`]);
    assert.deepEqual(envOf(check, 'update'), [`CI_KIT_PROJECT=${project}`, 'CI_KIT_BAKE_IF_STALE=1']);
    for (const job of [bake, check]) assert.equal(envOf(job), undefined, 'a redeploy clears no variable set by hand');
    assert.ok(envOf(verb(run.calls, 'run', 'deploy', 'ci-kit-webhook')[0]).includes(`CI_KIT_TOPIC=projects/${project}/topics/ci-kit-tick-requests`));
    const accounts = run.calls.flat().filter((a) => a.includes('.iam.gserviceaccount.com'));
    assert.ok(accounts.length > 0 && accounts.every((a) => a.includes(`@${project}.iam.gserviceaccount.com`)), 'the service accounts');
    assert.ok(verb(run.calls, 'scheduler', 'jobs').some((c) => c.includes(`--uri=https://run.googleapis.com/v2/projects/${project}/locations/us-central1/jobs/ci-kit-bake:run`)));
    assert.ok(run.state.policies.some((p) => p.documentation.content.includes(`--project=${project}`)), 'the alerts\' instructions');
    assert.doesNotMatch(JSON.stringify([run.calls, run.state]), new RegExp(other), 'nothing names the other project');
  });
}

test('without CI_KIT_PROJECT the project is read from the checkout\'s gce.json; one that is not a project id stops the deploy before any call', () => {
  const root = mkdtempSync(join(tmpdir(), 'ci-kit-deploy-project-'));
  try {
    for (const d of ['gce', 'pool/config', 'bin']) mkdirSync(join(root, d), { recursive: true });
    copyFileSync(SCRIPT, join(root, 'gce/deploy.sh'));
    writeFileSync(join(root, 'bin/gcloud'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALLS"\n', { mode: 0o755 });
    writeFileSync(join(root, 'bin/git'), `#!/bin/sh\necho ${'0'.repeat(40)}\n`, { mode: 0o755 }); // the root is no checkout
    const { CI_KIT_PROJECT: _, ...inherited } = process.env;
    const run = (gce, extra = {}) => {
      writeFileSync(join(root, 'pool/config/gce.json'), JSON.stringify(gce));
      writeFileSync(join(root, 'calls'), '');
      const out = spawnSync('bash', [join(root, 'gce/deploy.sh'), 'bake-schedule'], { cwd: root, encoding: 'utf8', env: { ...inherited, ...extra, PATH: `${join(root, 'bin')}:${process.env.PATH}`, CALLS: join(root, 'calls') } });
      return { ...out, calls: readFileSync(join(root, 'calls'), 'utf8') };
    };
    const file = run({ project: 'from-the-checkout' });
    assert.equal(file.status, 0, file.stderr);
    assert.match(file.calls, /--project=from-the-checkout .*projects\/from-the-checkout\/locations/s);
    assert.doesNotMatch(file.calls, /ssfskim-ci-pool/);
    for (const [gce, extra] of [[{}, {}], [{ project: 'ok-project' }, { CI_KIT_PROJECT: 'two,vars' }], [{ project: 'Not A Project' }, {}]]) {
      const bad = run(gce, extra);
      assert.equal(bad.status, 1, JSON.stringify([gce, extra]));
      assert.match(bad.stderr, /deploy: no project/);
      assert.equal(bad.calls, '', 'no gcloud call');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
