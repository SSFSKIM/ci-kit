// Host effects shared by ephemeral VM guests. Secrets reach Docker by environment, never by command line.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, chown, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { availableParallelism } from 'node:os';
import { workDir, IMAGE, SEEDS } from '../agent/docker.mjs';
import { jobImage, repoSlug } from '../bake/manifest.mjs';
import { jobRunArgs, METADATA_BLOCK } from './run.mjs';
import { watchGitTransfers } from './git-watchdog.mjs';

const sh = promisify(execFile);
// Tags are normalized, so only an explicit repository label establishes which repository owns the image.
export async function selectJobImage(repo, { exec = sh, log = console.log } = {}) {
  const selected = (image, reason = '') => {
    log(`job image ${image}${reason ? ` (${reason})` : ''}`);
    return image;
  };
  if (!repo) return selected(IMAGE, 'no repository supplied');
  const image = jobImage(repo);
  let label;
  try {
    const result = await exec('docker', ['image', 'inspect', '--format', '{{index .Config.Labels "CI_KIT_REPO"}}', image], { timeout: 10_000 });
    label = result.stdout.trim();
  } catch { return selected(IMAGE, 'repository image unavailable'); }
  if (label.toLowerCase() !== repo.toLowerCase()) return selected(IMAGE, 'repository image lacks matching CI_KIT_REPO');
  return selected(image);
}

// The seed of the job's repository (pool/bake/seeds.mjs), for jobRunArgs to mount, or null. As with the job image, a
// normalized name proves nothing: the seed's recorded repository must be this one, else no seed is mounted at all.
export async function selectSeed(repo, { seeds = SEEDS, log = console.log } = {}) {
  if (!repo) return null;
  const dir = join(seeds, `${repoSlug(repo)}.git`);
  let named;
  try { named = (await readFile(join(dir, 'ci-kit-repo'), 'utf8')).trim(); }
  catch { log('seed: none in the image'); return null; }
  if (named.toLowerCase() !== repo.toLowerCase()) { log(`seed: none (${dir} is another repository's)`); return null; }
  log(`seed ${dir}`);
  return dir;
}

export async function prepareContainer(name, { exec = sh, makeDir = mkdir, own = chown, blockIpv6 = false } = {}) {
  for (const rule of METADATA_BLOCK) {
    try { await exec('iptables', ['-C', ...rule]); }
    catch { await exec('iptables', ['-I', ...rule]); }
  }
  if (blockIpv6) {
    // FORWARD exists even when Docker's IPv6 network (and therefore its IPv6 DOCKER-USER chain) is disabled.
    const rule = ['FORWARD', '-d', 'fd00:ec2::254/128', '-j', 'DROP'];
    try { await exec('ip6tables', ['-C', ...rule]); }
    catch { await exec('ip6tables', ['-I', ...rule]); }
  }
  const work = workDir(name);
  await makeDir(work, { recursive: true });
  await own(work, 1001, 1001);
}

export function docker(args, { env = {}, capture = false, spawnProcess = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnProcess('docker', args, { env: { ...process.env, ...env }, stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'] });
    let out = '';
    child.stdout?.on('data', d => { out += d; process.stdout.write(d); });
    child.on('error', reject);
    child.on('close', code => resolve({ code: code ?? 1, out }));
  });
}

// Detached creation lets the EC2 guest distinguish a real container start from a Docker CLI spawn failure.
// Attach preserves the job's serial-console output; wait supplies its actual exit status even on attach errors.
// onGitRecord receives each git watchdog record as it is made (pool/vm/git-watchdog.mjs).
export async function runContainer({ name, repo, jit, smoke, placement, onStarted, onGitRecord, log = console.log, cpus = availableParallelism() },
  { exec = sh, runDocker = docker, watch = watchGitTransfers, seedFor = selectSeed } = {}) {
  const image = smoke ? IMAGE : await selectJobImage(repo, { exec, log });
  if (smoke) log(`job image ${image}`);
  const seed = smoke ? null : await seedFor(repo, { log });
  const args = jobRunArgs({ name, cpus, smoke, image, placement, seed });
  args.splice(args.indexOf('--rm'), 1, '--detach');
  const started = await exec('docker', args, { env: { ...process.env, CI_KIT_JIT: jit ?? '' }, timeout: 60_000 });
  if (!started.stdout.trim()) throw new Error('container did not start');
  const stopWatching = smoke ? async () => {} : watch(name, { log, onRecord: onGitRecord });
  let result, waited;
  try {
    await onStarted();
    // The container can exit between run and attach. Logs still retains its complete output in that case.
    result = await runDocker(['logs', '--follow', name], { capture: Boolean(smoke) });
    waited = await exec('docker', ['wait', name], { timeout: 10_000 });
  } finally { await stopWatching(); }
  const code = Number(waited.stdout.trim());
  if (!Number.isInteger(code) || waited.stdout.trim() === '') throw new Error('invalid container exit');
  return { code, out: result.out };
}
