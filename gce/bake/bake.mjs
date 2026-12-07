#!/usr/bin/env node
// The GCE bake (spec §3a Image, I12): builds the image family ci-kit-runner. It runs as the Cloud Run job ci-kit-bake
// (gce/deploy.sh), or from the Mac with gcloud's default account:
//   node gce/bake/bake.mjs
// No inbound network or ssh: the builder does its work through its startup script, reports through a guest
// attribute and powers off; this script images it only on `ok`, smoke-boots the image once in every placement of
// gce.json, runs one real Actions job on a VM booted from it, and marks it ready only when they pass. A placement whose
// smoke VM no zone or machine takes (capacity or quota: a stock-out, live 2026-10-21 in C4D us-central1) is skipped
// with a warning; a smoke VM that boots and fails fails the bake. The image is ready only when every machine family of
// gce.json passed a smoke (on a machine of that family) in at least one placement: it boots on each family's hardware,
// and a busy placement does not hold back every image. Every VM and runner registration
// the bake made is gone when it ends, a failed bake deletes its own image, and the two newest ready images are kept.
// Env (optional): CI_KIT_COMMIT, the kit commit to bake (default: main's head); CI_KIT_BAKE_RUN, the run id.
// CI_KIT_BAKE_IF_STALE=1: the separate hourly job checks declarations and running bakes before doing any build.
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createGce, accessToken, GceError } from '../../lib/gce.mjs';
import { createBakeAccess } from '../../pool/bake/github.mjs';
import { createAppTokens } from '../../lib/github-app.mjs';
import { createGitHub } from '../../lib/github.mjs';
import { checkStale } from './stale.mjs';
import { parseGceConfig, parseEc2Config } from '../launcher/config.mjs';
import { resolveManifest, verifyManifest, manifestLabels, bakeProviders, logRepoResults } from '../../pool/bake/manifest.mjs';
import {
  reportOutcome, checkOutcome, ownsBakeInstance, ownsBakeImage, refusedOutright, staleBakeInstances, staleBakeRunners, imagesToPrune, placements,
  smokeMachines, refusal, bakeRunId, bakeNames, builderInstance, smokeInstance, checkInstance, checkJitRequest, imageBody, fillBuilderScript,
  BUILDER_MACHINES, BAKE_TIMEOUT_MS, SMOKE_TIMEOUT_MS, CHECK_TIMEOUT_MS, CHECK, CHECK_SCOPE,
} from './plan.mjs';

const BAKE_FILTER = 'labels.ci-kit=gce-builder';
const IMAGE_FILTER = 'labels.ci-kit=gce-image';
const POLL_MS = 15_000;
// A runner whose VM was deleted mid-job stays busy until GitHub force-completes the job, which a run's cancellation
// does after up to 5 min; its unregister is retried 6 min, so the registration cannot outlive the bake.
const RUNNER_RETRIES = 13;
const RUNNER_RETRY_MS = 30_000;
const zoneOf = (instance) => instance.zone.split('/').pop();

// Creates the VM at the first attempt (plan.mjs placements) that takes it. Capacity moves to the next zone; quota
// skips the machine's remaining zones in that region, since quota is per region. Anything else fails the bake.
async function createFirst(gce, options, body, log) {
  const tried = [];
  const skip = new Set();
  for (const attempt of options) {
    const { machine, zone } = attempt;
    const where = `${machine}@${attempt.placement.region}`;
    if (skip.has(where)) continue;
    const spec = body(attempt);
    try {
      await gce.insertInstance(zone, spec);
      log(`${spec.name}: ${machine}@${zone} created`);
      return { name: spec.name, zone, machine };
    } catch (err) {
      const why = refusal(err);
      if (!why) throw err;
      tried.push(`${machine}@${zone} (${why})`);
      if (why === 'quota') skip.add(where);
    }
  }
  throw new Refused(`ci-kit: no placement took the VM: ${tried.join(', ')}`);
}

// Every attempt of createFirst was refused for capacity or quota: nothing was created.
class Refused extends Error {}

// A machine's family (c4d, c3d, …), and the families a placement's machines name.
const familyOf = (machine) => machine.split('-')[0];
const familiesOf = (placement) => new Set(Object.values(placement.machines).map(familyOf));

// One look at a bake VM: the instance and its report at `path`. The report is remembered across looks, since it may
// no longer be readable once the guest is off. A VM relabelled by someone (to keep it for debugging) is theirs from
// then on.
async function look(gce, vm, path, runId, last) {
  const instance = await gce.instance(vm.zone, vm.name);
  if (instance && !ownsBakeInstance(instance, runId)) throw new Error(`ci-kit: ${vm.name} is no longer this bake's (labels ${JSON.stringify(instance.labels ?? {})}); left untouched`);
  let report = last;
  if (instance) {
    try {
      report = (await gce.guestAttribute(vm.zone, vm.name, path)) ?? report;
    } catch (err) {
      if (!(err instanceof GceError && err.status === 404)) throw err;
    }
  }
  return { instance, report };
}

// Polls a builder or smoke VM until it reported and powered off, or failed.
async function awaitReport(gce, vm, path, timeoutMs, { runId, sleep, now, log }) {
  const start = now();
  let report = null, manifest = null;
  for (;;) {
    let instance;
    ({ instance, report } = await look(gce, vm, path, runId, report));
    // Guest attributes can disappear on poweroff; retain the manifest alongside the success report.
    if (instance && path === 'ci-kit/bake') {
      try { manifest = (await gce.guestAttribute(vm.zone, vm.name, 'ci-kit/manifest')) ?? manifest; }
      catch (err) { if (!(err instanceof GceError && err.status === 404)) throw err; }
    }
    const outcome = reportOutcome({ instance, report, elapsedMs: now() - start, timeoutMs });
    if (outcome.done) {
      log(`${vm.name}: ${outcome.ok ? 'ok' : outcome.reason} after ${Math.round((now() - start) / 1000)} s`);
      return { ...outcome, manifest };
    }
    await sleep(POLL_MS);
  }
}

async function deleteIfOwned(gce, vm, runId, log) {
  const instance = await gce.instance(vm.zone, vm.name);
  if (!instance || !ownsBakeInstance(instance, runId)) return;
  await gce.deleteInstance(vm.zone, vm.name);
  log(`${vm.name}: deleted`);
}

// Bake step 5: one real Actions job on a VM booted from the image. The bake registers the check runner, dispatches
// bake-check.yml to its label, and boots the check VM with the runner's JIT config, as the launcher boots a job VM.
// `check` records what exists (the runner's name and id, the run's id) for the cleanup. Returns the run's URL on a pass.
async function realJob(gce, gh, { cfg, names, runId, image, check, sleep, now, log }) {
  if ((await gh.getRepo(CHECK.repo)).private !== true) throw new Error(`ci-kit: ${CHECK.repo} is not private, and no runner is registered on a public repo`);
  check.name = names.runner; // set before the call: a registration whose response is lost has no id, but the cleanup finds it by name
  const jit = await gh.jitConfig(CHECK.repo, checkJitRequest(names));
  check.runner = jit.runner.id;
  log(`runner ${names.runner} registered in ${CHECK.repo}`);
  const start = now();
  const run = await gh.dispatchWorkflow(CHECK.repo, CHECK.workflow, { ref: CHECK.ref, inputs: { bake: String(runId) } });
  if (!run?.workflow_run_id) throw new Error(`ci-kit: dispatching ${CHECK.workflow} in ${CHECK.repo} returned no run`);
  check.run = run.workflow_run_id;
  log(`real job: ${run.html_url}`);
  const vm = await createFirst(gce, placements(cfg.placements, smokeMachines),
    ({ machine, zone, placement }) => checkInstance({ name: names.check, zone, machine, runId, image, diskGb: cfg.disk_gb, placement, egress: cfg.egress, jit: jit.encoded_jit_config }), log);
  let report = null;
  for (;;) {
    let instance;
    ({ instance, report } = await look(gce, vm, 'ci-kit/job', runId, report));
    const state = await gh.getRun(CHECK.repo, check.run);
    const jobs = state.status === 'completed' ? await gh.listJobs(CHECK.repo, check.run) : [];
    const elapsedMs = now() - start;
    const outcome = checkOutcome({
      vm: reportOutcome({ instance, report, elapsedMs, timeoutMs: CHECK_TIMEOUT_MS, ok: 'exit:0' }),
      run: state, jobs, runner: names.runner, elapsedMs, timeoutMs: CHECK_TIMEOUT_MS,
    });
    if (outcome.done) {
      log(`real job: ${outcome.ok ? 'passed' : outcome.reason} after ${Math.round(elapsedMs / 1000)} s`);
      if (!outcome.ok) throw new Error(`ci-kit: the real job did not pass: ${outcome.reason} (${run.html_url})`);
      return run.html_url;
    }
    await sleep(POLL_MS);
  }
}

// One bake. Returns { image, check } (the real job's run URL) once the image is ready; throws with the reason
// otherwise. gh: a GitHub client for ci-kit-sandbox (CHECK_SCOPE).
export async function runBake(gce, { cfg, sha, manifest, runId, token, gh, script, sleep, now = Date.now, log = () => {} }) {
  if (!manifest || manifest.kit_commit !== sha) throw new Error('ci-kit: the bake needs its resolved manifest');
  const names = bakeNames(runId, sha);
  const wait = { runId, sleep, now, log };
  const check = { name: null, runner: null, run: null };
  let image = null;
  let ready = false;
  for (const stale of staleBakeInstances(await gce.instances(BAKE_FILTER), now())) {
    await gce.deleteInstance(zoneOf(stale), stale.name);
    log(`${stale.name}: deleted, left by an earlier bake (created ${stale.creationTimestamp})`);
  }
  for (const stale of staleBakeRunners(await gh.runners(CHECK.repo), now())) {
    await gh.deleteRunner(CHECK.repo, stale.id).then(
      () => log(`runner ${stale.name}: unregistered, left by an earlier bake`),
      (err) => log(`runner ${stale.name}: left by an earlier bake, not unregistered: ${err.message}`),
    );
  }
  try {
    const builder = await createFirst(gce, placements(cfg.placements, () => BUILDER_MACHINES),
      ({ machine, zone, placement }) => builderInstance({ name: names.builder, zone, machine, runId, script, token, manifest, placement, egress: cfg.egress }), log);
    const built = await awaitReport(gce, builder, 'ci-kit/bake', BAKE_TIMEOUT_MS, wait);
    if (!built.ok) throw new Error(`ci-kit: the builder did not finish: ${built.reason}`);
    const actualManifest = verifyManifest(JSON.parse(built.manifest), manifest);
    logRepoResults(actualManifest, log);

    // The disk is consistent: the guest powered off after reporting. Re-check ownership right before imaging it.
    const owned = await gce.instance(builder.zone, builder.name);
    if (!owned || !ownsBakeInstance(owned, runId)) throw new Error(`ci-kit: ${builder.name} is gone or no longer this bake's`);
    // An insert refused outright made nothing of this run's (a name collision leaves the other image alone). One
    // whose outcome is uncertain may have made the image, so the cleanup looks for it, and deletes it only by label.
    try {
      const body = imageBody({ name: names.image, family: cfg.image_family, zone: builder.zone, disk: builder.name, sha, runId });
      Object.assign(body.labels, manifestLabels(actualManifest));
      await gce.insertImage(body);
    } catch (err) {
      if (!refusedOutright(err)) image = names.image;
      throw err;
    }
    image = names.image;
    log(`image ${image} created (unready)`);
    await deleteIfOwned(gce, builder, runId, log);

    const source = `projects/${cfg.project}/global/images/${image}`;
    const skipped = [];
    const proven = new Set();
    for (const [k, placement] of cfg.placements.entries()) {
      const name = `${names.smoke}-${k + 1}`;
      const label = `placement ${k + 1} (${[...familiesOf(placement)].join('/')}@${placement.region})`;
      let smoke;
      try {
        smoke = await createFirst(gce, placements([placement], smokeMachines),
          ({ machine, zone }) => smokeInstance({ name, zone, machine, runId, image: source, diskGb: cfg.disk_gb, placement, egress: cfg.egress }), log);
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        log(`warning: ${label} skipped: no zone took its smoke VM (${err.message.replace(/^ci-kit: no placement took the VM: /, '')})`);
        skipped.push(label);
        continue;
      }
      const checked = await awaitReport(gce, smoke, 'ci-kit/smoke', SMOKE_TIMEOUT_MS, wait);
      if (!checked.ok) throw new Error(`ci-kit: the smoke VM in placement ${k + 1} (${placement.region}) did not pass: ${checked.reason}`);
      await deleteIfOwned(gce, smoke, runId, log);
      proven.add(familyOf(smoke.machine)); // what booted, not the rest of the placement's machine map
    }
    const families = new Set(cfg.placements.flatMap((p) => [...familiesOf(p)]));
    const unproven = [...families].filter((f) => !proven.has(f));
    if (unproven.length) {
      const why = skipped.length ? `: ${skipped.join(', ')} ${skipped.length === 1 ? 'was' : 'were'} skipped` : '';
      throw new Error(`ci-kit: no smoke VM passed on ${unproven.join(', ')}${why}`);
    }

    const url = await realJob(gce, gh, { cfg, names, runId, image: source, check, ...wait });

    const made = (await gce.images(IMAGE_FILTER)).find((i) => i.name === image);
    await gce.setImageLabels(image, { ...made.labels, 'ci-kit-ready': 'true' });
    ready = true;
    log(`image ${image} is ready`);
    return { image, check: url, skipped, manifest: actualManifest };
  } finally {
    await cleanUp(gce, { cfg, runId, image: ready ? null : image, gh, check, sleep, now, log });
  }
}

// Every exit: the real job's run if it is still going (a job no runner took would wait in the queue for a day), this
// run's instances, its check runner, its own unready image, and the images retention drops. A failure here is logged,
// not thrown over the bake's own outcome; the next bake's sweeps and retention retry it.
async function cleanUp(gce, { cfg, runId, image, gh, check, sleep, now, log }) {
  const step = async (what, fn) => {
    try {
      await fn();
    } catch (err) {
      log(`cleanup: ${what} failed: ${err.message}`);
    }
  };
  if (check.run) {
    await step('real job run', async () => {
      if ((await gh.getRun(CHECK.repo, check.run)).status === 'completed') return;
      await gh.cancelRun(CHECK.repo, check.run);
      log(`cleanup: real job run ${check.run} cancelled`);
    });
  }
  await step('instances', async () => {
    for (const i of (await gce.instances(BAKE_FILTER)).filter((x) => ownsBakeInstance(x, runId))) {
      await gce.deleteInstance(zoneOf(i), i.name);
      log(`cleanup: ${i.name} deleted`);
    }
  });
  if (check.name) {
    await step('check runner', async () => {
      const id = check.runner ?? (await gh.runners(CHECK.repo)).find((r) => r.name === check.name)?.id;
      if (!id) return;
      for (let attempt = 1; ; attempt += 1) {
        try {
          await gh.deleteRunner(CHECK.repo, id);
          log(`cleanup: check runner ${id} unregistered`);
          return;
        } catch (err) {
          if (err.status === 404) return; // a JIT runner leaves on its own once its job is done
          if (err.status !== 422 || attempt >= RUNNER_RETRIES) throw new Error(`${err.message}; the next bake's sweep unregisters it`);
          await sleep(RUNNER_RETRY_MS);
        }
      }
    });
  }
  if (image) {
    await step('image', async () => {
      const found = await gce.image(image);
      if (!found) return;
      if (!ownsBakeImage(found, runId)) {
        log(`cleanup: image ${image} is not this bake's (labels ${JSON.stringify(found.labels ?? {})}); left untouched`);
        return;
      }
      await gce.deleteImage(image);
      log(`cleanup: unready image ${image} deleted`);
    });
  }
  await step('retention', async () => {
    for (const old of imagesToPrune(await gce.images(IMAGE_FILTER), { family: cfg.image_family, now: now() })) {
      await gce.deleteImage(old.name);
      log(`retention: image ${old.name} deleted (${old.labels['ci-kit-ready'] === 'true' ? 'ready, beyond the two newest' : 'unready, stale'})`);
    }
  });
}

async function mainHead() {
  const res = await fetch('https://api.github.com/repos/SSFSKIM/ci-kit/commits/main', {
    headers: { accept: 'application/vnd.github.sha' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`ci-kit: could not read the kit's main (HTTP ${res.status})`);
  return (await res.text()).trim();
}

async function main() {
  const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
  // The gce.json bundled at the bake job's deploy, not main's (spec 2026-10-21, The bake).
  const cfg = parseGceConfig(await readFile(new URL('../../pool/config/gce.json', import.meta.url), 'utf8'));
  const googleToken = accessToken();
  const gce = createGce({ project: cfg.project, token: googleToken });
  const app = { appId: (await gce.secret('ci-kit-app-id')).trim(), pem: await gce.secret('ci-kit-app-key') };
  // One-hour builder tokens: contents read on the served repositories, never the real-job credentials.
  const access = createBakeAccess(app, cfg.repos);
  const contents = access.gh;
  let ec2Config = null;
  try { ec2Config = parseEc2Config(await readFile(new URL('../../pool/config/ec2.json', import.meta.url), 'utf8')); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  const accounts = ec2Config?.accounts ?? [];
  // A stale check continues here, in this execution, for the providers it found stale; the weekly/manual bake
  // remains unconditional and bakes every provider.
  // An EC2 account the check could not read fails the execution, after the providers it could read are handled.
  let only, unread = [];
  const failUnread = () => { if (unread.length) throw new Error(`bake: not checked: ${unread.join(', ')} (its images could not be read, above)`); };
  if (process.env.CI_KIT_BAKE_IF_STALE === '1') {
    ({ stale: only, unread } = await checkStale({
      cfg, gce, gh: contents, accounts, token: googleToken,
      execution: process.env.CLOUD_RUN_EXECUTION, job: process.env.CLOUD_RUN_JOB, log,
    }));
    if (!only.length) return failUnread();
  }
  const sha = process.env.CI_KIT_COMMIT || (await mainHead());
  const runId = process.env.CI_KIT_BAKE_RUN || bakeRunId(new Date());
  // The real job's: ci-kit-sandbox only, minted as needed, so it is fresh after a long build.
  const gh = createGitHub(createAppTokens({ ...app, repo: 'SSFSKIM/ci-kit-sandbox', scope: CHECK_SCOPE }));
  const script = fillBuilderScript(await readFile(new URL('./builder.sh', import.meta.url), 'utf8'), { sha });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  log(`bake ${runId}: kit ${sha.slice(0, 8)}, project ${cfg.project}, ${only ? `only the stale ${only.join(', ')}` : `gce and ${accounts.length} EC2 accounts`}`);
  await bakeProviders({
    resolve: () => resolveManifest({ sha, gh: contents, repos: cfg.repos }),
    gce: async (manifest) => runBake(gce, { cfg, sha, manifest, runId, token: await access.builderToken(), gh, script, sleep, log }),
    accounts, only,
    ec2: async (account, manifest) => {
      const { createAws } = await import('../../lib/aws.mjs');
      const { runEc2Bake } = await import('../../ec2/bake/bake.mjs');
      // The bake role can launch builders only. The runtime role can launch only pool-image smoke/job VMs.
      const aws = createAws({ roleArn: account.roles.bake, region: account.region, log });
      const runtimeAws = createAws({ roleArn: account.roles.launcher, region: account.region, log });
      return runEc2Bake(aws, { runtimeAws, cfg: account, manifest, runId,
        token: await access.builderToken(), gh,
        script: await readFile(new URL('../../ec2/bake/builder.sh', import.meta.url), 'utf8'), sleep, log });
    },
  });
  log(`done: ${only ? only.join(', ') : 'every configured provider'} passed smoke and its real sandbox job`);
  failUnread();
}

// Both sides canonical: argv[1] is the path as typed, the module URL is resolved through symlinks.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
