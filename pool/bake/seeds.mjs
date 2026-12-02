// The history of each repository in the bake manifest (each served repository with a setup declaration), baked into
// the image as a bare repository, `<SEEDS>/<repoSlug>.git`, with the repository's name in its `ci-kit-repo`. The guest
// mounts a job's own repository's seed into its container (pool/vm/container.mjs selectSeed), and the job-started hook
// (pool/image/job-started.sh) lends it to the empty workspace, so actions/checkout fetches only what changed since the
// bake rather than the whole repository. A seed is a cache: one that fails is removed and logged, its repository's jobs
// check out as they would without it, and the bake goes on.
import { readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SEEDS, GIT_ENV } from '../agent/docker.mjs';
import { repoSlug } from './manifest.mjs';
import { fileBytes } from './smoke-source.mjs';

// What actions/checkout fetches at fetch-depth 0, so the seed's refs give a checkout haves for every branch and tag the
// bake saw. Its objects serve a shallow checkout as well: the fetch negotiates from them whatever its depth.
const REFSPECS = ['+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*'];
// All the seeds' fetches together: what outlasts it is left unseeded. A 1.3 GB full history took p99 277 s and max 384 s
// from us-west4 (week to 2026-12-02). Nor does a fetch run past the builder's 25th minute (its uptime), so seeds never
// push a slow build past its deadline: GCE waits 30 min for the builder's report (whose own build took 15 min on
// 2026-11-28), EC2 45 min for its build and compaction.
const BUDGET_MS = 8 * 60_000;
const LATEST_S = 25 * 60;
const uptime = () => Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);

// manifest: the bake manifest, whose repos get a seed each; auth: repo → the fetch's credential environment;
// exec(bin, args, {env, capture, timeout}) runs a command; `origin` is GitHub's URL; uptimeSeconds: the builder's.
// Returns {repo: {ok, bytes}}.
export async function bakeSeeds({ manifest, auth, exec, seeds = SEEDS, origin = 'https://github.com', log = console.log, uptimeSeconds = uptime }) {
  await mkdir(seeds, { recursive: true });
  const results = {}, deadline = Date.now() + Math.min(BUDGET_MS, (LATEST_S - uptimeSeconds()) * 1000);
  for (const [repo, entry] of Object.entries(manifest.repos ?? {})) {
    const dir = join(seeds, `${repoSlug(repo)}.git`);
    await rm(dir, { recursive: true, force: true });
    try {
      const timeout = deadline - Date.now();
      if (timeout <= 0) throw new Error('the seeds\' fetch time is spent');
      // No remote in the seed's config: the URL is the fetch's argument and the credential its environment.
      await exec('git', ['init', '--quiet', '--bare', dir]);
      await exec('git', ['-C', dir, '-c', 'protocol.version=2', 'fetch', '--quiet', '--no-tags', `${origin}/${repo}`, ...REFSPECS],
        { env: { ...auth(repo), ...GIT_ENV }, timeout });
      // HEAD is the commit the hook gives a workspace: the default branch's tip this bake resolved.
      const head = await exec('git', ['-C', dir, 'rev-parse', '--verify', '--quiet', `${entry.revision}^{commit}`], { capture: true });
      await exec('git', ['-C', dir, 'update-ref', '--no-deref', 'HEAD', head]);
      const config = await exec('git', ['-C', dir, 'config', '--local', '--name-only', '--list'], { capture: true });
      if (config.split('\n').some((key) => !key.startsWith('core.'))) throw new Error('its config holds more than core settings');
      await writeFile(join(dir, 'ci-kit-repo'), `${repo}\n`);
      results[repo] = { ok: true, bytes: await fileBytes(dir) };
      log(`ci-kit bake: ${repo} seed at ${head.slice(0, 12)}: ${results[repo].bytes} bytes`);
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      results[repo] = { ok: false };
      log(`ci-kit bake: ${repo} seed FAILED (best effort; its jobs check out without one): ${error.message}`);
    }
  }
  // Owned like the rest of the cache by the runner (uid 1001), the user a job's git runs as, so git's ownership check
  // (safe.directory) has nothing to refuse when the hook and the checkout's fetch read it.
  await exec('chown', ['-R', '1001:1001', seeds]);
  return results;
}
