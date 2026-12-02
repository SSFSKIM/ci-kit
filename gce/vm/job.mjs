#!/usr/bin/env node
// A GCE job VM's one task (spec §3a VM lifecycle step 3), run at boot by ci-kit-gce-job.service: block the job
// container from the metadata server (DNS stays open), then run the job container with the JIT config from this VM's
// metadata, or, on the bake's smoke VM, the smoke check. A job's stalled git transfers are ended (pool/vm/git-watchdog.mjs). The result goes to a guest attribute (ci-kit/job=exit:<code>,
// or ci-kit/smoke=ok|failed:<check>); the unit powers the VM off when this exits, however it exits.
// The JIT config reaches the container only through the docker CLI's environment, never a command line or a log.
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { prepareContainer, docker, selectJobImage, selectSeed } from '../../pool/vm/container.mjs';
import { jobRunArgs, arrivingPlacement, vmMode, smokeVerdict } from './run.mjs';
import { smokeJobImages } from '../../pool/bake/job-images.mjs';
import { watchGitTransfers } from '../../pool/vm/git-watchdog.mjs';

const MD = 'http://169.254.169.254/computeMetadata/v1/instance';
const log = (...a) => console.log(`ci-kit gce job (up ${readFileSync('/proc/uptime', 'utf8').split(' ')[0]} s):`, ...a);

async function meta(path) {
  const res = await fetch(`${MD}/${path}`, { headers: { 'metadata-flavor': 'Google' }, signal: AbortSignal.timeout(10_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`metadata ${path}: HTTP ${res.status}`);
  return res.text();
}

async function report(key, value) {
  try {
    const res = await fetch(`${MD}/guest-attributes/ci-kit/${key}`, {
      method: 'PUT',
      headers: { 'metadata-flavor': 'Google' },
      body: value,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    log(`could not report ci-kit/${key}=${value}: ${err.message}`);
  }
}

// The VM's machine type and zone (the last segment of metadata's machine-type and zone paths) and its provisioning
// (the launcher's ci-kit-provisioning attribute), for the job's log and summary, as they arrive (arrivingPlacement).
export function placementOf(meta) {
  const last = (v) => v?.trim().split('/').at(-1);
  return arrivingPlacement({
    machine: meta('machine-type').then(last), zone: meta('zone').then(last), provisioning: meta('attributes/ci-kit-provisioning').then((v) => v?.trim()),
  });
}

export async function runGuest({ meta, log, report, prepareContainer, docker, smokeJobImages, selectJobImage, selectSeed, watchGitTransfers, cpus }) {
  const name = await meta('name');
  const mode = vmMode({ jit: await meta('attributes/ci-kit-jit'), smoke: await meta('attributes/ci-kit-smoke') });
  log(`${name}: ${mode.kind}`);
  if (mode.kind === 'none') {
    await report('job', 'failed:no-jit');
    process.exitCode = 1;
    return;
  }
  const placement = mode.kind === 'job' ? placementOf(meta) : {};
  await prepareContainer(name);

  if (mode.kind === 'smoke') {
    try { await smokeJobImages(); }
    catch (error) {
      log(error.message);
      await report('smoke', 'failed:setup-images');
      return;
    }
    const { code, out } = await docker(jobRunArgs({ name, cpus, smoke: { expectCpus: mode.expectCpus } }), { capture: true });
    const verdict = smokeVerdict(out, code);
    log(`smoke: ${verdict}`);
    await report('smoke', verdict);
    return;
  }
  const jit = await meta('attributes/ci-kit-jit');
  const repo = await meta('attributes/ci-kit-repo');
  const image = await selectJobImage(repo, { log });
  const seed = await selectSeed(repo, { log });
  const stopWatching = watchGitTransfers(name, { log });
  const { code } = await docker(jobRunArgs({ name, cpus, image, placement, seed }), { env: { CI_KIT_JIT: jit } }).finally(stopWatching);
  log(`job container exited ${code}`);
  await report('job', `exit:${code}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runGuest({ meta, log, report, prepareContainer, docker, smokeJobImages, selectJobImage, selectSeed, watchGitTransfers,
    cpus: availableParallelism() })
    .catch(async (err) => {
      log(`failed: ${err.message}`);
      await report('job', 'failed:unit');
      process.exit(1);
    });
}
