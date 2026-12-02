import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGuest } from '../../gce/vm/job.mjs';
import { selectJobImage } from '../../pool/vm/container.mjs';

function fixture({ repo, present = true, smoke = null, jit = 'secret-jit', label = repo } = {}) {
  const calls = [];
  const values = { name: 'ci-kit-gce-test', 'attributes/ci-kit-jit': jit, 'attributes/ci-kit-smoke': smoke,
    'attributes/ci-kit-repo': repo ?? null, 'machine-type': 'projects/123/machineTypes/c3d-highcpu-4\n',
    zone: 'projects/123/zones/us-central1-a', 'attributes/ci-kit-provisioning': 'spot' };
  return { calls, deps: {
    meta: async key => { calls.push(['metadata', key]); return values[key]; },
    report: async (...args) => calls.push(['report', ...args]),
    log: text => calls.push(['log', text]),
    prepareContainer: async name => calls.push(['prepare', name]),
    smokeJobImages: async () => calls.push(['smoke-images']),
    cpus: 4,
    selectSeed: async (repo, { log }) => { calls.push(['seed', repo]); log(`seed for ${repo}`); return repo ? `/seeds/${repo}.git` : null; },
    selectJobImage: (repo, options) => selectJobImage(repo, { ...options, exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (!present) throw new Error('No such image');
      return { stdout: `${label}\n` };
    } }),
    watchGitTransfers: (name, options) => {
      calls.push(['watch', name, options.log]);
      return async () => calls.push(['unwatch', name]);
    },
    docker: async (args, options) => {
      calls.push(['run', args, options]);
      return { code: 0, out: 'ci-kit smoke: ok\n' };
    },
  } };
}

for (const [scenario, repo, present, expected, label = repo] of [
  ['both deployed', 'SSFSKIM/MAWS', true, 'ci-kit-job/ssfskim-maws:latest'],
  ['image first, old launcher', undefined, true, 'ci-kit-runner:latest'],
  ['launcher first, no repository image yet', 'SSFSKIM/MAWS', false, 'ci-kit-runner:latest'],
  ['normalized alias belongs to another repo', 'SSFSKIM/tool-box', true, 'ci-kit-runner:latest', 'SSFSKIM/tool.box'],
  ['old image has no identity label', 'SSFSKIM/MAWS', true, 'ci-kit-runner:latest', ''],
]) {
  test(`GCE ${scenario}: the actual startup selects and announces its image before Docker`, async () => {
    const f = fixture({ repo, present, label });
    await runGuest(f.deps);
    const runIndex = f.calls.findIndex(c => c[0] === 'run');
    const [, args, options] = f.calls[runIndex];
    assert.equal(args.at(-1), expected);
    const logIndex = f.calls.findIndex(c => c[0] === 'log' && c[1].startsWith(`job image ${expected}`));
    assert.ok(logIndex >= 0 && logIndex < runIndex);
    if (repo && present && label?.toLowerCase() !== repo.toLowerCase()) assert.match(f.calls[logIndex][1], /lacks matching CI_KIT_REPO/);
    assert.deepEqual(options.env, { CI_KIT_JIT: 'secret-jit' });
    // The job's repository's seed, and no other, is mounted read-only (pool/vm/container.mjs selectSeed).
    assert.ok(f.calls.findIndex(c => c[0] === 'seed' && c[1] === repo) < runIndex);
    assert.equal(args.includes(`/seeds/${repo}.git:/var/lib/ci-kit/seed.git:ro`), Boolean(repo));
    assert.ok(!args.includes('secret-jit'));
    assert.deepEqual(f.calls.at(-1), ['report', 'job', 'exit:0']);
    // The job container's git transfers are watched while it runs, and only then.
    const ops = f.calls.map(c => c[0]).filter(op => ['watch', 'run', 'unwatch'].includes(op));
    assert.deepEqual(ops, ['watch', 'run', 'unwatch']);
    assert.deepEqual(f.calls.find(c => c[0] === 'watch'), ['watch', 'ci-kit-gce-test', f.deps.log]);
  });
}

test('GCE stops watching the job container even when Docker fails', async () => {
  const f = fixture({ repo: 'SSFSKIM/MAWS' });
  f.deps.docker = async () => { throw new Error('docker gone'); };
  await assert.rejects(runGuest(f.deps), /docker gone/);
  assert.deepEqual(f.calls.filter(c => c[0] === 'unwatch'), [['unwatch', 'ci-kit-gce-test']]);
});

test('GCE smoke stays on the base and checks every baked repository image separately', async () => {
  const f = fixture({ repo: 'SSFSKIM/MAWS', smoke: '4', jit: null });
  await runGuest(f.deps);
  assert.ok(f.calls.some(c => c[0] === 'smoke-images'));
  assert.equal(f.calls.find(c => c[0] === 'run')[1].at(-1), 'ci-kit-runner:latest');
  assert.ok(!f.calls.some(c => c[0] === 'docker'));
  assert.deepEqual(f.calls.at(-1), ['report', 'smoke', 'ok']);
  assert.ok(!f.calls.some(c => c[0] === 'watch'));
});

test('GCE tells the job container its machine type, zone and provisioning from the metadata', async () => {
  const f = fixture({ repo: 'SSFSKIM/MAWS' });
  await runGuest(f.deps);
  const args = f.calls.find(c => c[0] === 'run')[1];
  for (const e of ['CI_KIT_MACHINE=c3d-highcpu-4', 'CI_KIT_ZONE=us-central1-a', 'CI_KIT_PROVISIONING=spot']) assert.ok(args.includes(e), e);
});

test('GCE starts the job container without waiting for placement metadata that never answers or fails', async () => {
  const f = fixture({ repo: 'SSFSKIM/MAWS' });
  const meta = f.deps.meta;
  f.deps.meta = key => {
    if (key === 'machine-type') return new Promise(() => {}); // a stalled metadata endpoint
    if (key === 'attributes/ci-kit-provisioning') return Promise.reject(new Error('metadata: HTTP 503'));
    return meta(key);
  };
  await runGuest(f.deps);
  const args = f.calls.find(c => c[0] === 'run')[1];
  assert.ok(args.includes('CI_KIT_ZONE=us-central1-a'));
  assert.ok(!args.some(a => /^CI_KIT_(MACHINE|PROVISIONING)=/.test(a)));
  assert.deepEqual(f.calls.at(-1), ['report', 'job', 'exit:0']);
});
